import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type {
  GeminiLiveBrowserActionInput,
  GeminiLiveDesktopInput,
  GeminiLiveOpenUrlOrAppInput,
} from '@hi0/managed-agent';
import type { ActivityHighlightKind, McpToolName } from '@hi0/protocol';
import { isExplicitPrivacyTakeoverActive, type ArbiterSnapshot } from './arbiter.js';
import { raceWithTimeout, withTimeoutOrNull } from './async-timeout.js';
import { resolveCdpEditCommands } from './host-browser-manager.js';
import { parseCdpKeyCombo } from './mcp-runtime.js';
import { redactSecretText } from './redaction.js';
import type { ShadowCompositor } from './shadow-compositor.js';
import {
  buildDetectDomSecretFieldExpr,
  classifyIrreversibleControlCommitment,
} from './ui-commitment-guard.js';
import type {
  CdpBatchCommand,
  CdpBatchResult,
  CdpCallOptions,
  CdpCommandResult,
  CdpTarget,
  LaunchAppResult,
} from './vm-driver.js';

export interface LiveReflexVmLike {
  launchApp(app: string, args?: string[]): Promise<LaunchAppResult>;
  cdpTargets?(cdpPort?: number, options?: CdpCallOptions): Promise<CdpTarget[]>;
  isCdpTargetsKnownUnsupported?(): boolean;
  cdpCommand?<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    cdpPort?: number,
    options?: CdpCallOptions,
  ): Promise<CdpCommandResult<T>>;
  cdpBatch?(
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    cdpPort?: number,
    options?: CdpCallOptions,
  ): Promise<CdpBatchResult>;
}

export interface LiveReflexHostBrowserLike {
  isEnabled(): boolean;
  isRunning(): boolean;
  getActiveTabId?(): string | null;
  getStatus?(): {
    viewport?: { width: number; height: number; dpr?: number };
    screencastActive?: boolean;
  };
  getLatestScreencastJpeg?(
    targetId?: string,
  ): {
    buffer: Buffer;
    updatedAt: number;
    live?: boolean;
    capturedAt?: number;
    targetId?: string;
    seq?: number;
  } | null;
  onScreencastFrame?(
    listener: (info: { targetId: string; seq: number }) => void,
  ): () => void;
  shouldPreferForDesktopScreenshot?(visibleWaylandWindowCount: number): boolean;
  markWaylandActive?(): void;
  closeAll?(): Promise<unknown>;
  launchApp(app: string, args?: string[]): Promise<LaunchAppResult | null>;
  openTab?(
    url: string,
    options?: { background?: boolean },
  ): Promise<{
    ok: boolean;
    tab?: { id?: string; targetId?: string; url?: string; title?: string };
    activeTabId?: string | null;
    error?: string;
  } | null>;
  activateTab?(
    targetId: string,
  ): Promise<{
    ok: boolean;
    activeTabId?: string | null;
    error?: string;
  } | null>;
  closeTab?(
    targetId: string,
  ): Promise<{
    ok: boolean;
    activeTabId?: string | null;
    error?: string;
  } | null>;
  navigateTab?(
    targetId: string,
    url: string,
  ): Promise<{
    ok: boolean;
    error?: string;
  } | null>;
  cdpTargets(options?: CdpCallOptions): Promise<CdpTarget[]>;
  cdpCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    options?: CdpCallOptions,
  ): Promise<CdpCommandResult<T>>;
  cdpBatch?(
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    options?: CdpCallOptions,
  ): Promise<CdpBatchResult>;
}

export interface ReflexPointerActionEvent {
  summary: string;
  tool?: McpToolName;
  windowKey: string;
  kind: ActivityHighlightKind;
  x: number;
  y: number;
  width?: number;
  height?: number;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  durationMs?: number;
  sessionId?: string;
  client?: string;
  targetId?: string;
  refLabel?: string;
  deltaY?: number;
  keyLabel?: string;
}

export interface LiveReflexActuatorDeps {
  arbiter?: {
    getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
    guardMcpTool?: (tool: McpToolName) => unknown;
  };
  vm?: LiveReflexVmLike;
  hostBrowser?: LiveReflexHostBrowserLike | null;
  getShadow?: () => ShadowCompositor | undefined;
  getUiLanguage?: () => string | null | undefined;
  onPointerAction?: (event: ReflexPointerActionEvent) => void;
  onAfterVisualMutation?: () => void | Promise<void>;
  /** Milliseconds to let UI/modal/game-tile animations settle before post-action ground-truth diff (default 95ms). */
  postActionSettleMs?: number;
  /** Optional search engine query URL prefix override (defaults to `https://duckduckgo.com/?q=`). */
  searchBaseUrl?: string;
  /** Maximum milliseconds to wait for `Runtime.evaluate` probes in `evalCdpJson` (default 1500ms). */
  cdpEvalTimeoutMs?: number;
  /** Maximum milliseconds to wait for non-eval CDP commands in reflex actuators (default 1500ms). */
  cdpCommandTimeoutMs?: number;
  /** Maximum milliseconds to wait for CDP target listing in reflex actuators (default 1000ms). */
  cdpTargetsTimeoutMs?: number;
}

export interface LiveReflexActuators {
  openUrlOrApp(input: GeminiLiveOpenUrlOrAppInput): Promise<Record<string, unknown>>;
  browserAction(input: GeminiLiveBrowserActionInput): Promise<Record<string, unknown>>;
  desktopInput(input: GeminiLiveDesktopInput): Promise<Record<string, unknown>>;
  probeActivePageState(): Promise<Record<string, unknown> | null>;
  stopActiveKeyBurst(): boolean;
  isKeyBurstActive(): boolean;
  adjustActiveKeyBurstSpeed(
    mode: 'faster' | 'max' | 'slower',
  ): { adjusted: boolean; intervalMs?: number };
  getActiveKeyBurstIntervalMs(): number | null;
}

export interface RawDomPageSummary {
  readyState?: string;
  url?: string;
  title?: string;
  headings?: string[];
  topItems?: string[];
  organicLinks?: string[];
  textPreview?: string;
}

interface RawInteractiveProbe {
  __hi0InteractiveProbe?: true;
  url?: string;
  title?: string;
  scrollY?: number;
  viewportW?: number;
  viewportH?: number;
  activeDialog?: { text: string; buttons: string[] } | null;
  visibleButtons?: string[];
  hasPasswordField?: boolean;
  liveStateSummary?: string;
  stateSig?: string;
}

const FORBIDDEN_URL_SCHEME_RE =
  /^(?:javascript|data|vbscript|blob|chrome|chrome-extension|devtools|view-source):/i;

const NO_UI_CHANGE_WARNING =
  'NO_UI_CHANGE: The screen and page state did NOT change after this action (possibly blocked by a confirmation dialog, unfocused canvas, invalid move direction, or missed target). Do NOT claim the action succeeded — check activeDialog / visibleButtons / liveStateSummary and respond honestly.';

export const READ_PAGE_SUMMARY_EXPR = `(() => {
  const clean = (s, max = 180) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = window.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || '1') > 0.04;
  };
  const isChromeNoise = (el) => {
    if (!el || typeof el.closest !== 'function') return false;
    return Boolean(
      el.closest(
        'header, nav, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"]',
      ),
    );
  };
  const readyState = document.readyState || 'loading';
  const url = location.href || '';
  const title = clean(document.title, 180);
  const seen = new Set();
  const headings = [];
  for (const el of document.querySelectorAll('h1, h2, h3, [role="heading"]')) {
    if (headings.length >= 12) break;
    if (!isVisible(el) || isChromeNoise(el)) continue;
    const t = clean(el.innerText || el.textContent, 140);
    if (t.length >= 2 && !seen.has(t)) {
      seen.add(t);
      headings.push(t);
    }
  }
  const topItems = [];
  const organicCandidates = [];
  const seenHosts = new Set();
  const skipHostRe = /(?:^|\\.)(?:duckduckgo\\.com|google\\.[a-z.]+|bing\\.com|yahoo\\.com|yandex\\.[a-z.]+|baidu\\.com|apps\\.apple\\.com|play\\.google\\.com)$/i;
  const loginWallHostRe = /(?:^|\\.)(?:x\\.com|twitter\\.com|instagram\\.com|facebook\\.com|threads\\.net)$/i;
  const lowValuePathRe = /^\\/(?:download|app|apps|login|signin|signup|register|privacy|terms|about|help|contact)(?:\\/|$)/i;
  const pushOrganicHref = (rawHref, titleHint = '') => {
    if (!rawHref || organicCandidates.length >= 12) return;
    try {
      let u = new URL(rawHref, location.href);
      if (skipHostRe.test(u.hostname.toLowerCase())) {
        const redir = u.searchParams.get('uddg') || u.searchParams.get('url') || u.searchParams.get('q');
        if (redir && /^https:\\/\\//i.test(redir)) {
          u = new URL(redir);
        } else {
          return;
        }
      }
      if (u.protocol !== 'https:' || u.username || u.password) return;
      const h = u.hostname.toLowerCase();
      if (!h || skipHostRe.test(h) || h === (location.hostname || '').toLowerCase() || h.includes(':')) return;
      if (
        /^(?:localhost|127\\.|10\\.|192\\.168\\.|169\\.254\\.|0\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.)/.test(h) ||
        h.endsWith('.local') ||
        h.endsWith('.localhost')
      ) {
        return;
      }
      const rootKey = h.replace(/^www\\./, '');
      if (seenHosts.has(rootKey)) return;
      seenHosts.add(rootKey);
      const pathClean = u.pathname.replace(/\\/+$/, '') || '/';
      let score = 10;
      if (pathClean !== '/') score += 6;
      if (pathClean.split('/').filter(Boolean).length >= 2) score += 3;
      if (lowValuePathRe.test(pathClean)) score -= 12;
      if (loginWallHostRe.test(h)) score -= 9;
      if (/下载|App\\s*Store|官方下载|客户端/i.test(titleHint)) score -= 8;
      organicCandidates.push({ url: u.toString(), score, idx: organicCandidates.length });
    } catch (_) {}
  };
  for (const resEl of document.querySelectorAll('article[data-testid="result"], li[data-layout="organic"], [data-nrn="result"], .result, .web-result, li.b_algo, #search .g')) {
    if (!isVisible(resEl)) continue;
    const h3El = resEl.querySelector('h3');
    const linkEl =
      resEl.querySelector('a[data-testid="result-title-a"][href], a.result__a[href], h2 a[href], h3 a[href], a[href^="http"]') ||
      (h3El && typeof h3El.closest === 'function' ? h3El.closest('a[href]') : null);
    if (linkEl) {
      const titleTxt = clean(linkEl.innerText || linkEl.textContent, 110);
      pushOrganicHref(linkEl.getAttribute('href') || linkEl.href, titleTxt);
      if (topItems.length < 16) {
        const snipEl = resEl.querySelector('[data-result="snippet"], .result__snippet, .b_caption p, [data-sncf]');
        const snipTxt = snipEl ? clean(snipEl.innerText || snipEl.textContent, 140) : '';
        const combined = snipTxt && titleTxt ? clean(titleTxt + ' — ' + snipTxt, 200) : titleTxt;
        if (combined.length >= 8 && !seen.has(combined)) {
          seen.add(combined);
          if (titleTxt) seen.add(titleTxt);
          topItems.push(combined);
        }
      }
    }
  }
  const organicLinks = organicCandidates
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
    .slice(0, 6)
    .map((c) => c.url);
  const boilerplateRe = /^(?:登录|注册|下载|首页|更多|关注|收藏|分享|返回|展开|收起|Sign in|Log in|Sign up|Home|More|Menu|Download|Privacy|Terms)$/i;
  const collectItems = (selector, minLen = 8) => {
    for (const el of document.querySelectorAll(selector)) {
      if (topItems.length >= 16) break;
      if (!isVisible(el) || isChromeNoise(el)) continue;
      const t = clean(el.innerText || el.textContent, 160);
      if (t.length >= minLen && !boilerplateRe.test(t) && !seen.has(t)) {
        seen.add(t);
        topItems.push(t);
      }
    }
  };
  collectItems('.titleline > a, article h2, article h3, main h2, main h3, [data-testid*="headline"], .cc-cd-cb-l a, .cc-cd a', 6);
  if (topItems.length < 5) {
    collectItems('main li a, [role="main"] a, article a, [class*="hot"] a, [class*="rank"] a, [class*="news"] a, [class*="feed"] a, [class*="list"] a, [class*="card"] a, table a', 8);
  }
  if (topItems.length < 3) {
    collectItems('a[href]', 12);
  }
  let textPreview = '';
  if (headings.length === 0 && topItems.length < 3 && document.body) {
    const excludedTags = new Set([
      'SCRIPT',
      'STYLE',
      'NOSCRIPT',
      'TEMPLATE',
      'SVG',
      'HEADER',
      'NAV',
      'FOOTER',
      'ASIDE',
    ]);
    const excludedRoles = new Set(['navigation', 'banner', 'contentinfo']);
    const isExcludedPreviewNode = (el) => {
      if (!el) return false;
      if (excludedTags.has(String(el.tagName || '').toUpperCase())) return true;
      const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
      return Boolean(role && excludedRoles.has(role));
    };
    const collectBoundedBodyText = (root, maxChars) => {
      const chunks = [];
      let len = 0;
      let node = root.firstChild;
      while (node && len < maxChars) {
        let descend = false;
        if (node.nodeType === 3) {
          const chunk = String(node.nodeValue || '').replace(/\\s+/g, ' ').trim();
          if (chunk) {
            const sep = chunks.length > 0 ? 1 : 0;
            const remaining = maxChars - len - sep;
            if (remaining <= 0) break;
            const piece = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
            chunks.push(piece);
            len += sep + piece.length;
          }
        } else if (node.nodeType === 1 && !isExcludedPreviewNode(node)) {
          descend = true;
        }
        if (len >= maxChars) break;
        if (descend && node.firstChild) {
          node = node.firstChild;
          continue;
        }
        while (node && node !== root) {
          if (node.nextSibling) {
            node = node.nextSibling;
            break;
          }
          node = node.parentNode;
        }
        if (!node || node === root) break;
      }
      return chunks.join(' ');
    };
    const stripped = clean(collectBoundedBodyText(document.body, 1100), 1100);
    if (stripped && !/<meta\\b|function\\s+\\w+\\s*\\(/i.test(stripped)) {
      textPreview = stripped;
    } else {
      const rendered = clean(document.body.innerText, 1100);
      if (rendered && !/<meta\\b|function\\s+\\w+\\s*\\(/i.test(rendered)) {
        textPreview = rendered;
      }
    }
  }
  return { readyState, url, title, headings, topItems, organicLinks, textPreview };
})()`;

/**
 * Fast (< 5ms) post-action ground-truth probe across DOM apps, confirmation modals,
 * same-origin localStorage interactive boards, and <canvas> pixels.
 */
const PROBE_INTERACTIVE_STATE_EXPR = `(() => {
  const clean = (s, max = 140) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
  const fnv1a = (str) => {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  };
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const st = window.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || '1') > 0.04;
  };
  const extractButtonsIn = (root, cap = 14) => {
    const out = [];
    const seen = new Set();
    const collect = (els, checkPointer) => {
      for (const el of els) {
        if (out.length >= cap) break;
        if (!isVisible(el)) continue;
        if (el.disabled === true || el.getAttribute?.('aria-disabled') === 'true') continue;
        if (checkPointer) {
          const tag = el.tagName;
          if (tag === 'DIV' || tag === 'SPAN') {
            if (el.children.length > 2) continue;
            if (window.getComputedStyle(el).cursor !== 'pointer') continue;
          }
        }
        const label = clean(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('value'), 44);
        if (label.length >= 2 && label.length <= 40 && !seen.has(label)) {
          seen.add(label);
          out.push(label);
        }
      }
    };
    collect(root.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]'), false);
    if (out.length < cap) {
      collect(root.querySelectorAll('a, div, span'), true);
    }
    return out;
  };

  let activeDialog = null;
  const dialogCandidates = Array.from(
    document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'),
  );
  for (const el of document.querySelectorAll('div, section')) {
    if (dialogCandidates.length >= 10) break;
    if (!isVisible(el)) continue;
    if (el.matches('header, nav, footer, aside') || el.closest('header, nav, footer, aside')) continue;
    const st = window.getComputedStyle(el);
    const z = parseInt(st.zIndex || '0', 10);
    const r = el.getBoundingClientRect();
    const isOverlayBg =
      (st.backdropFilter && st.backdropFilter !== 'none') ||
      /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0?\.[1-9]\d*\s*\)/.test(st.backgroundColor || '');
    if (st.position === 'fixed' && z >= 5 && r.width >= 180 && r.height >= 80) {
      const txtLen = clean(el.innerText || el.textContent, 460).length;
      if (txtLen > 0 && txtLen <= 420) {
        dialogCandidates.push(el);
      }
    } else if (
      st.position === 'absolute' &&
      (z >= 10 || isOverlayBg) &&
      r.width >= 180 &&
      r.width <= window.innerWidth * 0.94 &&
      r.height >= 80 &&
      r.height <= window.innerHeight * 0.9
    ) {
      const txtLen = clean(el.innerText || el.textContent, 360).length;
      if (txtLen > 0 && txtLen <= 320) {
        dialogCandidates.push(el);
      }
    }
  }
  for (const dlg of dialogCandidates) {
    if (!isVisible(dlg)) continue;
    const btns = extractButtonsIn(dlg, 6);
    const txt = clean(dlg.innerText || dlg.textContent, 200);
    if (txt && (btns.length >= 1 || dlg.matches('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'))) {
      activeDialog = { text: txt, buttons: btns };
      break;
    }
  }

  const rawVisibleButtons = extractButtonsIn(document, 14);
  const visibleButtons = [];
  const vbSeen = new Set();
  for (const b of [...(activeDialog ? activeDialog.buttons : []), ...rawVisibleButtons]) {
    if (visibleButtons.length >= 14) break;
    if (!vbSeen.has(b)) {
      vbSeen.add(b);
      visibleButtons.push(b);
    }
  }
  const hasPasswordField = Array.from(
    document.querySelectorAll('input[type="password"], input[autocomplete="current-password"], input[autocomplete="new-password"]'),
  ).some(isVisible);

  // Extract compact live game/board/score state when present (DOM or same-origin localStorage)
  const stateParts = [];
  let rawStorageFinger = '';
  try {
    const ls = window.localStorage;
    if (ls) {
      for (let i = 0; i < Math.min(ls.length, 24); i++) {
        const k = ls.key(i) || '';
        if (!/game|board|grid|puzzle|score|state/i.test(k)) continue;
        const v = ls.getItem(k) || '';
        if (!v || v.length > 12000) continue;
        rawStorageFinger += k + ':' + fnv1a(v) + ';';
        if (v[0] === '{' || v[0] === '[') {
          try {
            const parsed = JSON.parse(v);
            const obj = parsed && typeof parsed === 'object' ? (parsed.gameState || parsed.state || parsed) : null;
            if (obj && typeof obj === 'object') {
              if (typeof obj.score === 'number') stateParts.push('score=' + obj.score);
              if (typeof obj.over === 'boolean' && obj.over) stateParts.push('gameOver=true');
              if (typeof obj.won === 'boolean' && obj.won) stateParts.push('won=true');
              const grid = obj.board || (obj.grid && obj.grid.cells) || obj.cells || obj.tiles;
              if (Array.isArray(grid) && grid.length >= 2 && grid.length <= 8) {
                const rows = grid.map((row) =>
                  Array.isArray(row)
                    ? row.map((c) => (c == null ? '.' : typeof c === 'number' ? c : (c.value ?? '.'))).join(',')
                    : '',
                ).filter(Boolean);
                if (rows.length >= 2) stateParts.push('board=[' + rows.join(' / ') + ']');
              }
            }
          } catch (_) {}
        }
      }
    }
  } catch (_) {}

  if (!stateParts.some((p) => p.startsWith('board='))) {
    const tileEls = Array.from(document.querySelectorAll('.tile, [class*="tile-"]')).filter(isVisible);
    if (tileEls.length > 0 && tileEls.length <= 40) {
      const vals = tileEls
        .map((t) => clean(t.innerText || t.textContent, 12))
        .filter((v) => /^\\d+$/.test(v));
      if (vals.length > 0) {
        stateParts.push('tiles=' + vals.slice(0, 16).join(','));
      }
    }
  }

  let canvasFinger = '';
  try {
    const canvases = Array.from(document.querySelectorAll('canvas')).filter(isVisible);
    if (canvases.length > 0) {
      const probeC = document.createElement('canvas');
      probeC.width = 16;
      probeC.height = 16;
      const pctx = probeC.getContext('2d');
      if (pctx) {
        for (let ci = 0; ci < Math.min(2, canvases.length); ci++) {
          pctx.clearRect(0, 0, 16, 16);
          pctx.drawImage(canvases[ci], 0, 0, 16, 16);
          const data = pctx.getImageData(0, 0, 16, 16).data;
          let acc = '';
          for (let p = 0; p < data.length; p += 16) {
            acc += ((data[p] + data[p + 1] + data[p + 2]) >> 4).toString(16);
          }
          canvasFinger += fnv1a(acc) + ';';
        }
      }
    }
  } catch (_) {}

  const bodyText = clean(document.body ? (document.body.innerText || document.body.textContent) : '', 420);
  if (stateParts.length === 0 && bodyText) {
    stateParts.push('text=' + bodyText.slice(0, 200));
  }

  const scrollY = Math.round(window.scrollY || 0);
  const url = location.href || '';
  const title = clean(document.title, 140);
  const sigInput = [
    url,
    title,
    scrollY,
    activeDialog ? activeDialog.text + '|' + activeDialog.buttons.join(',') : '',
    visibleButtons.join(','),
    rawStorageFinger,
    canvasFinger,
    fnv1a(bodyText),
  ].join('||');

  return {
    __hi0InteractiveProbe: true,
    url,
    title,
    scrollY,
    viewportW: Math.max(1, Math.round(window.innerWidth || 1280)),
    viewportH: Math.max(1, Math.round(window.innerHeight || 800)),
    activeDialog,
    visibleButtons,
    hasPasswordField,
    liveStateSummary: stateParts.join(' | ').slice(0, 320),
    stateSig: fnv1a(sigInput),
  };
})()`;

const DEFAULT_CDP_EVAL_TIMEOUT_MS = 1_500;
const DEFAULT_CDP_COMMAND_TIMEOUT_MS = 1_500;
const DEFAULT_CDP_TARGETS_TIMEOUT_MS = 1_000;

function isCdpTimeoutError(message: string | undefined): boolean {
  return typeof message === 'string' && /timed?\s*out|aborted|timeout/i.test(message);
}

async function evalCdpJsonWithTimeout<T = unknown>(
  cdpCommand: <R = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    options?: CdpCallOptions,
  ) => Promise<CdpCommandResult<R>>,
  expression: string,
  targetId?: string,
  timeoutMs = DEFAULT_CDP_EVAL_TIMEOUT_MS,
): Promise<T | null> {
  try {
    const res = await withTimeoutOrNull(
      cdpCommand<{
        result?: { value?: T };
        exceptionDetails?: { text?: string };
      }>(
        'Runtime.evaluate',
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
        },
        targetId,
        { timeoutMs },
      ),
      timeoutMs,
    );
    if (!res || !res.ok || res.result?.exceptionDetails) {
      return null;
    }
    return (res.result?.result?.value as T | undefined) ?? null;
  } catch {
    return null;
  }
}

export { evalCdpJsonWithTimeout as evalCdpJson };

async function racePageNavigate(
  cdpCommand: <R = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    options?: CdpCallOptions,
  ) => Promise<CdpCommandResult<R>>,
  url: string,
  targetId: string,
  timeoutMs: number,
): Promise<
  | { kind: 'done'; res: CdpCommandResult<{ errorText?: string }> }
  | { kind: 'timeout' }
> {
  let navPromise: Promise<CdpCommandResult<{ errorText?: string }>>;
  try {
    navPromise = cdpCommand<{ errorText?: string }>('Page.navigate', { url }, targetId, {
      timeoutMs,
    });
  } catch (err) {
    return {
      kind: 'done',
      res: {
        ok: false,
        error: redactSecretText(err instanceof Error ? err.message : String(err)),
      },
    };
  }

  const outcome = await raceWithTimeout(navPromise, timeoutMs, {
    onLateRejection: (err) => {
      const msg = redactSecretText(err instanceof Error ? err.message : String(err));
      console.warn(`[hi0-reflex] late Page.navigate rejection targetId=${targetId} error=${msg}`);
    },
  });

  if (outcome.status === 'resolved') {
    return { kind: 'done', res: outcome.value };
  }
  if (outcome.status === 'rejected') {
    const msg = redactSecretText(
      outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
    );
    return {
      kind: 'done',
      res: { ok: false, error: msg },
    };
  }
  return { kind: 'timeout' };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

export function isBlankOrNewTabPageUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed || trimmed === 'about:blank') return true;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
      /^\/new-tab\/?$/.test(parsed.pathname)
    ) {
      return true;
    }
  } catch {
    // Non-URL
  }
  return false;
}

export function normalizeComparableUrl(rawUrl: string | null | undefined): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

const DEFAULT_REFLEX_SEARCH_BASE_URL = 'https://duckduckgo.com/?q=';

const SEARCH_ENGINE_HOST_RE =
  /(?:^|\.)(?:duckduckgo\.com|google\.[a-z.]+|bing\.com|yahoo\.com|yandex\.[a-z.]+|baidu\.com)$/i;

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    host.includes(':')
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

const CANONICAL_QUERY_SITES: ReadonlyArray<{ pattern: RegExp; url: string }> = [
  { pattern: /\b(?:hacker\s*news|hn\s+(?:top|front|stories|today|news))\b/i, url: 'https://news.ycombinator.com/' },
  { pattern: /\bgithub\s+trending\b/i, url: 'https://github.com/trending' },
  { pattern: /\bproduct\s*hunt\b/i, url: 'https://www.producthunt.com/' },
  { pattern: /\barxiv\b/i, url: 'https://arxiv.org/' },
  { pattern: /\bwikipedia\b/i, url: 'https://www.wikipedia.org/' },
  { pattern: /^(?:(?:open|play|打|玩|打开)\s*)*2048(?:\s*(?:game|online|小?游戏|网页版?))?$/i, url: 'https://play2048.co/' },
];

const ANTI_BOT_CHALLENGE_RE =
  /(?:verify\s+you\s+are\s+human|are\s+you\s+a\s+robot|just\s+a\s+moment|attention\s+required|enable\s+javascript\s+and\s+cookies|datadome|slide\s+right\s+to\s+complete|我不是机器人|向右滑动|安全验证|人机验证|提升会员[帐账]户安全)/i;

function resolveCanonicalSiteForQuery(rawQuery: string): string | null {
  const clean = rawQuery.trim();
  if (!clean) return null;
  // Only shortcut when the query is clearly asking for that canonical hub's frontpage/top stories
  // (not searching for a specific deep article or multi-word troubleshooting question)
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length > 7) return null;
  for (const entry of CANONICAL_QUERY_SITES) {
    if (entry.pattern.test(clean)) {
      if (
        entry.url === 'https://www.wikipedia.org/' &&
        !/^(?:open\s+)?wikipedia$/i.test(clean)
      ) {
        continue;
      }
      return entry.url;
    }
  }
  return null;
}

function isAntiBotOrCaptchaSummary(summary: {
  pageTitle?: string;
  topHeadlinesOrTextPreview?: readonly string[];
}): boolean {
  const combined = `${summary.pageTitle ?? ''} ${(summary.topHeadlinesOrTextPreview ?? []).join(' ')}`;
  return ANTI_BOT_CHALLENGE_RE.test(combined);
}

export function buildReflexSearchUrl(
  rawQuery: string,
  searchBaseUrl = DEFAULT_REFLEX_SEARCH_BASE_URL,
): string | null {
  const clean = rawQuery.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 320);
  if (!clean) return null;
  const canonical = resolveCanonicalSiteForQuery(clean);
  if (canonical) return canonical;
  const candidate = `${searchBaseUrl}${encodeURIComponent(clean)}`;
  return normalizeReflexUrl(candidate);
}

export function isSearchEnginePageUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return SEARCH_ENGINE_HOST_RE.test(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isDomPageSummaryReady(
  candidate: RawDomPageSummary | null | undefined,
  expectedUrl: string,
  previousUrl?: string,
): boolean {
  if (!candidate || candidate.readyState === 'loading') {
    return false;
  }
  if (isBlankOrNewTabPageUrl(candidate.url) && !isBlankOrNewTabPageUrl(expectedUrl)) {
    return false;
  }
  if (
    previousUrl &&
    previousUrl !== expectedUrl &&
    candidate.url &&
    candidate.url === previousUrl
  ) {
    return false;
  }
  if (isSearchEnginePageUrl(expectedUrl) || isSearchEnginePageUrl(candidate.url)) {
    return (candidate.organicLinks?.length ?? 0) > 0;
  }
  const hasStructuredBody =
    (candidate.topItems?.length ?? 0) > 0 ||
    (candidate.headings?.length ?? 0) > 0 ||
    Boolean(candidate.textPreview && candidate.textPreview.trim().length >= 20);
  if (hasStructuredBody) {
    return true;
  }
  return (
    (candidate.readyState === 'complete' || candidate.readyState === undefined) &&
    Boolean(candidate.title && candidate.title.trim())
  );
}

export function isSafeExternalOrganicUrl(rawHref: string): string | null {
  if (typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  if (!trimmed || FORBIDDEN_URL_SCHEME_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes('.') || SEARCH_ENGINE_HOST_RE.test(host)) {
      return null;
    }
    if (isPrivateOrLocalHostname(host)) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function normalizeReflexUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (FORBIDDEN_URL_SCHEME_RE.test(trimmed)) return null;
  if (trimmed === 'about:blank') return 'about:blank';

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'file:') return null;
      const host = parsed.hostname.toLowerCase();
      if (host !== '' && host !== 'localhost') return null;
      const decoded = decodeURIComponent(parsed.pathname);
      if (decoded.includes('\0')) return null;
      const normalized = posix.normalize(decoded);
      if (normalized === '/workspace' || normalized.startsWith('/workspace/')) {
        return `file://${normalized}`;
      }
    } catch {
      return null;
    }
    return null;
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname || parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

const SPOKEN_APP_ALIASES: Record<string, string> = {
  terminal: 'foot',
  shell: 'foot',
  console: 'foot',
  bash: 'foot',
  zsh: 'foot',
  '终端': 'foot',
  '命令行': 'foot',
  browser: 'chromium',
  chrome: 'chromium',
  'google-chrome': 'chromium',
  '浏览器': 'chromium',
  files: 'thunar',
  'file-manager': 'thunar',
  '文件': 'thunar',
  '文件管理器': 'thunar',
  vscode: 'code',
  'vs code': 'code',
  '代码编辑器': 'code',
  '编辑器': 'code',
};

export function resolveReflexAppId(rawApp: string): string {
  const clean = rawApp.trim().toLowerCase();
  return SPOKEN_APP_ALIASES[clean] ?? clean;
}

export function sanitizeCompactPageSummary(raw: RawDomPageSummary | null | undefined): {
  url: string;
  title: string;
  headings: string[];
  topItems: string[];
  organicLinks: string[];
  textPreview?: string;
} {
  const maxChars = 4_200;
  let usedChars = 0;
  const takeClean = (val: unknown, itemCap = 200): string | null => {
    if (typeof val !== 'string') return null;
    const scrubbed = redactSecretText(val).replace(/\s+/g, ' ').trim().slice(0, itemCap);
    if (!scrubbed) return null;
    if (usedChars + scrubbed.length > maxChars) return null;
    usedChars += scrubbed.length;
    return scrubbed;
  };

  const url = takeClean(raw?.url, 320) ?? '';
  const title = takeClean(raw?.title, 180) ?? '';
  const headings: string[] = [];
  if (Array.isArray(raw?.headings)) {
    for (const h of raw.headings) {
      const c = takeClean(h, 140);
      if (c) headings.push(c);
      if (headings.length >= 12) break;
    }
  }
  const topItems: string[] = [];
  if (Array.isArray(raw?.topItems)) {
    for (const item of raw.topItems) {
      const c = takeClean(item, 200);
      if (c) topItems.push(c);
      if (topItems.length >= 16) break;
    }
  }
  const organicLinks: string[] = [];
  const seenOrganicHosts = new Set<string>();
  if (Array.isArray(raw?.organicLinks)) {
    for (const link of raw.organicLinks) {
      if (typeof link !== 'string') continue;
      const safeUrl = isSafeExternalOrganicUrl(link);
      if (!safeUrl) continue;
      const hostKey = new URL(safeUrl).hostname.toLowerCase().replace(/^www\./, '');
      if (seenOrganicHosts.has(hostKey)) continue;
      seenOrganicHosts.add(hostKey);
      organicLinks.push(safeUrl);
      if (organicLinks.length >= 6) break;
    }
  }
  const textPreview =
    headings.length === 0 && topItems.length < 3
      ? (takeClean(raw?.textPreview, 960) ?? undefined)
      : undefined;

  return {
    url,
    title,
    headings,
    topItems,
    organicLinks,
    ...(textPreview ? { textPreview } : {}),
  };
}

function formatGroundedProbeFields(
  before: RawInteractiveProbe | null,
  after: RawInteractiveProbe | null,
): Record<string, unknown> {
  if (!after || !after.__hi0InteractiveProbe) {
    return {};
  }
  const hasBefore = Boolean(before && before.__hi0InteractiveProbe);
  const uiChanged = hasBefore ? before!.stateSig !== after.stateSig : true;
  const activeDialog = after.activeDialog
    ? {
        text: redactSecretText(after.activeDialog.text).slice(0, 200),
        buttons: (after.activeDialog.buttons ?? [])
          .map((b) => redactSecretText(b).slice(0, 44))
          .slice(0, 6),
      }
    : null;
  const visibleButtons = (after.visibleButtons ?? [])
    .map((b) => redactSecretText(b).slice(0, 44))
    .slice(0, 14);
  const liveStateSummary = after.liveStateSummary
    ? redactSecretText(after.liveStateSummary).slice(0, 320)
    : undefined;

  let urlChanged: string | undefined;
  let titleChanged: string | undefined;
  let dialogOpened: boolean | undefined;
  let addedButtons: string[] | undefined;
  let removedButtons: string[] | undefined;

  if (hasBefore) {
    if (after.url && before!.url && after.url !== before!.url) {
      urlChanged = redactSecretText(after.url).slice(0, 320);
    }
    if (after.title && after.title !== (before!.title ?? '')) {
      titleChanged = redactSecretText(after.title).slice(0, 180);
    }
    if (!before!.activeDialog && activeDialog) {
      dialogOpened = true;
    }
    const prevSet = new Set(
      (before!.visibleButtons ?? []).map((b) => redactSecretText(b).slice(0, 44)),
    );
    const nextSet = new Set(visibleButtons);
    const added = visibleButtons.filter((b) => !prevSet.has(b)).slice(0, 6);
    const removed = Array.from(prevSet)
      .filter((b) => !nextSet.has(b))
      .slice(0, 6);
    if (added.length > 0) addedButtons = added;
    if (removed.length > 0) removedButtons = removed;
  }

  return {
    uiChanged,
    ...(activeDialog ? { activeDialog } : {}),
    ...(dialogOpened ? { dialogOpened: true } : {}),
    ...(dialogOpened && activeDialog && activeDialog.buttons.length > 0
      ? {
          nextStepHint:
            'A dialog opened on screen. If you intend to complete the action, call browser_action({ action: "click_text", text: "<button label>" }) with one of activeDialog.buttons.',
        }
      : {}),
    ...(after.hasPasswordField ? { hasPasswordField: true } : {}),
    ...(urlChanged ? { urlChanged } : {}),
    ...(titleChanged ? { titleChanged } : {}),
    ...(addedButtons ? { addedButtons } : {}),
    ...(removedButtons ? { removedButtons } : {}),
    ...(visibleButtons.length > 0 ? { visibleButtons } : {}),
    ...(liveStateSummary ? { liveStateSummary } : {}),
    ...(!uiChanged ? { warning: NO_UI_CHANGE_WARNING } : {}),
  };
}

function pickActiveOrPrimaryPageTarget(
  targets: readonly CdpTarget[],
  activeTabId?: string | null,
): CdpTarget | undefined {
  const pages = targets.filter(
    (t) =>
      t.type === 'page' &&
      !t.url.startsWith('devtools://') &&
      !t.url.startsWith('chrome-extension://'),
  );
  const cleanActive = typeof activeTabId === 'string' ? activeTabId.trim() : '';
  if (cleanActive) {
    const matched = pages.find(
      (t) => t.targetId === cleanActive || t.tabId === cleanActive,
    );
    if (matched) return matched;
  }
  return pages[0];
}

export function createLiveReflexActuators(deps: LiveReflexActuatorDeps): LiveReflexActuators {
  let actionCounter = 0;
  const settleDelayMs = Math.max(0, deps.postActionSettleMs ?? 45);
  let activeKeyBurstControl: {
    cancel: () => void;
    adjustSpeed: (mode: 'faster' | 'max' | 'slower') => number;
    getIntervalMs: () => number;
  } | null = null;
  let lastFocusedKeyTargetId: string | null = null;
  const stopActiveKeyBurst = (): boolean => {
    if (!activeKeyBurstControl) return false;
    const ctrl = activeKeyBurstControl;
    activeKeyBurstControl = null;
    ctrl.cancel();
    return true;
  };
  const isKeyBurstActive = (): boolean => activeKeyBurstControl !== null;
  const adjustActiveKeyBurstSpeed = (
    mode: 'faster' | 'max' | 'slower',
  ): { adjusted: boolean; intervalMs?: number } => {
    if (!activeKeyBurstControl) return { adjusted: false };
    return {
      adjusted: true,
      intervalMs: activeKeyBurstControl.adjustSpeed(mode),
    };
  };
  const getActiveKeyBurstIntervalMs = (): number | null =>
    activeKeyBurstControl ? activeKeyBurstControl.getIntervalMs() : null;

  const notifyVisualMutation = async (): Promise<void> => {
    if (isExplicitPrivacyTakeoverActive(deps.arbiter)) return;
    try {
      await deps.onAfterVisualMutation?.();
    } catch {
      // Non-fatal
    }
  };

  const cdpEvalTimeoutMs = Math.max(
    10,
    Math.floor(deps.cdpEvalTimeoutMs ?? DEFAULT_CDP_EVAL_TIMEOUT_MS),
  );
  const cdpCommandTimeoutMs = Math.max(
    10,
    Math.floor(deps.cdpCommandTimeoutMs ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS),
  );
  const cdpTargetsTimeoutMs = Math.max(
    10,
    Math.floor(deps.cdpTargetsTimeoutMs ?? DEFAULT_CDP_TARGETS_TIMEOUT_MS),
  );

  const runCdpCommand = async <T = unknown>(
    cdpCommand: <R = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
      options?: CdpCallOptions,
    ) => Promise<CdpCommandResult<R>>,
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    timeoutMs = cdpCommandTimeoutMs,
  ): Promise<CdpCommandResult<T>> => {
    let op: Promise<CdpCommandResult<T>>;
    try {
      op = cdpCommand<T>(method, params, targetId, { timeoutMs });
    } catch (err) {
      return {
        ok: false,
        targetId: targetId ?? null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const outcome = await raceWithTimeout(op, timeoutMs, {
      onLateRejection: () => undefined,
    });
    if (outcome.status === 'resolved') {
      return outcome.value;
    }
    if (outcome.status === 'timed_out') {
      return {
        ok: false,
        targetId: targetId ?? null,
        error: `CDP command timed out after ${timeoutMs}ms: ${method}`,
      };
    }
    const errMsg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    return {
      ok: false,
      targetId: targetId ?? null,
      error: errMsg,
    };
  };

  const runCdpTargets = async (
    cdpTargets: (options?: CdpCallOptions) => Promise<CdpTarget[]>,
    timeoutMs = cdpTargetsTimeoutMs,
  ): Promise<
    { ok: true; targets: CdpTarget[] } | { ok: false; timedOut: boolean; error: string }
  > => {
    let op: Promise<CdpTarget[]>;
    try {
      op = cdpTargets({ timeoutMs });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        timedOut: isCdpTimeoutError(errMsg),
        error: errMsg,
      };
    }
    const outcome = await raceWithTimeout(op, timeoutMs + 50, {
      onLateRejection: () => undefined,
    });
    if (outcome.status === 'resolved') {
      return { ok: true, targets: outcome.value };
    }
    if (outcome.status === 'timed_out') {
      return {
        ok: false,
        timedOut: true,
        error: `CDP target discovery timed out after ${timeoutMs}ms`,
      };
    }
    const errMsg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    return {
      ok: false,
      timedOut: isCdpTimeoutError(errMsg),
      error: errMsg,
    };
  };

  const resolveCdpBackend = (): {
    kind: 'host-browser' | 'vm';
    getActiveTabId: () => string | null;
    activateTab: (targetId: string) => Promise<void>;
    cdpTargets: (options?: CdpCallOptions) => Promise<CdpTarget[]>;
    cdpCommand: <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
      options?: CdpCallOptions,
    ) => Promise<CdpCommandResult<T>>;
    cdpBatch?: (
      commands: readonly CdpBatchCommand[],
      targetId?: string,
      options?: CdpCallOptions,
    ) => Promise<CdpBatchResult>;
  } | null => {
    if (deps.hostBrowser?.isEnabled()) {
      const hb = deps.hostBrowser;
      const hbCmd = <T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        targetId?: string,
        options?: CdpCallOptions,
      ) => hb.cdpCommand<T>(method, params, targetId, options);
      return {
        kind: 'host-browser',
        getActiveTabId: () => hb.getActiveTabId?.() ?? null,
        activateTab: async (targetId: string) => {
          if (typeof hb.activateTab === 'function') {
            await hb.activateTab(targetId).catch(() => undefined);
            return;
          }
          await Promise.allSettled([
            runCdpCommand(hbCmd, 'Target.activateTarget', { targetId }),
            runCdpCommand(hbCmd, 'Page.bringToFront', {}, targetId),
          ]);
        },
        cdpTargets: (options?: CdpCallOptions) => hb.cdpTargets(options),
        cdpCommand: hbCmd,
        ...(typeof hb.cdpBatch === 'function'
          ? {
              cdpBatch: (
                commands: readonly CdpBatchCommand[],
                targetId?: string,
                options?: CdpCallOptions,
              ) => hb.cdpBatch!(commands, targetId, options),
            }
          : {}),
      };
    }
    if (deps.vm?.cdpCommand) {
      const vm = deps.vm;
      const vmCmd = <T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        targetId?: string,
        options?: CdpCallOptions,
      ) => vm.cdpCommand!<T>(method, params, targetId, undefined, options);
      return {
        kind: 'vm',
        getActiveTabId: () => null,
        activateTab: async (targetId: string) => {
          await Promise.allSettled([
            runCdpCommand(vmCmd, 'Target.activateTarget', { targetId }),
            runCdpCommand(vmCmd, 'Page.bringToFront', {}, targetId),
          ]);
        },
        cdpTargets: (options?: CdpCallOptions) =>
          vm.cdpTargets && !vm.isCdpTargetsKnownUnsupported?.()
            ? vm.cdpTargets(undefined, options)
            : Promise.resolve([]),
        cdpCommand: vmCmd,
        ...(typeof vm.cdpBatch === 'function'
          ? {
              cdpBatch: (
                commands: readonly CdpBatchCommand[],
                targetId?: string,
                options?: CdpCallOptions,
              ) => vm.cdpBatch!(commands, targetId, undefined, options),
            }
          : {}),
      };
    }
    return null;
  };

  const dispatchCdpBatch = async (
    target: {
      cdpCommand: <T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        targetId?: string,
        options?: CdpCallOptions,
      ) => Promise<CdpCommandResult<T>>;
      cdpBatch?: (
        commands: readonly CdpBatchCommand[],
        targetId?: string,
        options?: CdpCallOptions,
      ) => Promise<CdpBatchResult>;
    },
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    timeoutMs = cdpCommandTimeoutMs,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (commands.length === 0) {
      return { ok: true };
    }
    if (typeof target.cdpBatch === 'function') {
      let op: Promise<CdpBatchResult>;
      try {
        op = target.cdpBatch(commands, targetId, { timeoutMs });
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      const outcome = await raceWithTimeout(op, timeoutMs, {
        onLateRejection: () => undefined,
      });
      if (outcome.status === 'resolved') {
        const batchRes = outcome.value;
        return {
          ok: batchRes.ok,
          ...(batchRes.error ? { error: batchRes.error } : {}),
        };
      }
      if (outcome.status === 'timed_out') {
        return {
          ok: false,
          error: `CDP batch timed out after ${timeoutMs}ms`,
        };
      }
      return {
        ok: false,
        error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
      };
    }
    const boundCmd = <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      tid?: string,
      options?: CdpCallOptions,
    ) => target.cdpCommand<T>(method, params, tid, options);
    let lastRes: CdpCommandResult<unknown> = { ok: true };
    for (const cmd of commands) {
      lastRes = await runCdpCommand(boundCmd, cmd.method, cmd.params, targetId, timeoutMs);
      if (!lastRes.ok) {
        return {
          ok: false,
          ...(lastRes.error ? { error: lastRes.error } : {}),
        };
      }
    }
    return {
      ok: lastRes.ok,
      ...(lastRes.error ? { error: lastRes.error } : {}),
    };
  };
  const evalCdpJson = <T = unknown>(
    cdpCommand: <R = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
      options?: CdpCallOptions,
    ) => Promise<CdpCommandResult<R>>,
    expression: string,
    targetId?: string,
  ): Promise<T | null> =>
    evalCdpJsonWithTimeout<T>(cdpCommand, expression, targetId, cdpEvalTimeoutMs);

  const probeInteractivePage = async (
    cdpCommand: <R = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
      options?: CdpCallOptions,
    ) => Promise<CdpCommandResult<R>>,
    targetId?: string,
  ): Promise<RawInteractiveProbe | null> => {
    const res = await evalCdpJson<RawInteractiveProbe>(
      cdpCommand,
      PROBE_INTERACTIVE_STATE_EXPR,
      targetId,
    );
    return res && res.__hi0InteractiveProbe ? res : null;
  };

  const captureShadowHash = async (shadow: ShadowCompositor): Promise<string | null> => {
    if (typeof shadow.screenshotEncoded !== 'function') return null;
    try {
      const shot = await shadow.screenshotEncoded(undefined, {
        format: 'jpeg',
        quality: 35,
        scale: 0.25,
      });
      if (!shot?.data?.length) return null;
      return createHash('sha256').update(shot.data).digest('hex').slice(0, 16);
    } catch {
      return null;
    }
  };

  const focusAndMaximizeWaylandChromium = async (): Promise<void> => {
    const shadow = deps.getShadow?.();
    if (!shadow) return;
    try {
      await shadow.ensureConnected(400);
      const win = shadow
        .windows()
        .find(
          (w) =>
            !w.hidden &&
            (/chromium|chrome/i.test(w.appId ?? '') || /chromium|chrome/i.test(w.title ?? '')),
        );
      if (win && (!win.maximized || !win.focused)) {
        await shadow.windowAction({ windowId: win.key }, 'bounds', { layout: 'maximize' });
      }
    } catch {
      // Non-fatal
    }
  };

  const isZhUi = (): boolean => deps.getUiLanguage?.() !== 'en';
  const emitPointer = (event: ReflexPointerActionEvent): void => {
    try {
      deps.onPointerAction?.(event);
    } catch {
      // Never block desktop actuation on visual pointer telemetry
    }
  };

  const focusInteractiveSurface = async (
    cdpCommand: <R = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
      options?: CdpCallOptions,
    ) => Promise<CdpCommandResult<R>>,
    targetId?: string,
  ): Promise<void> => {
    await evalCdpJson(
      cdpCommand,
      `(() => {
        if (typeof window.focus === 'function') window.focus();
        const a = document.activeElement;
        const tag = a && a.tagName ? String(a.tagName).toUpperCase() : '';
        const isTextInput =
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          Boolean(a && a.isContentEditable);
        if (
          a &&
          !isTextInput &&
          (tag === 'BUTTON' || tag === 'A' || a.getAttribute?.('role') === 'button')
        ) {
          if (typeof a.blur === 'function') a.blur();
        }
        const cur = document.activeElement;
        if (!cur || cur === document.documentElement || cur === document.body) {
          const c = document.querySelector(
            'canvas, [role="application"], [tabindex]:not(button):not(a)',
          );
          if (c && typeof c.focus === 'function') c.focus({ preventScroll: true });
          else if (document.body && typeof document.body.focus === 'function') {
            document.body.focus({ preventScroll: true });
          }
        }
        return true;
      })()`,
      targetId,
    );
  };

  return {
    async openUrlOrApp(input: GeminiLiveOpenUrlOrAppInput): Promise<Record<string, unknown>> {
      const startedAt = Date.now();
      const actionSeq = ++actionCounter;
      if (isExplicitPrivacyTakeoverActive(deps.arbiter)) {
        return {
          ok: false,
          code: 'HUMAN_IN_CONTROL',
          error: 'HUMAN_IN_CONTROL',
        };
      }

      const searchQueries: string[] = [];
      const seenQueryKeys = new Set<string>();
      const pushSearchQuery = (rawQ: unknown) => {
        if (typeof rawQ !== 'string') return;
        const cleanQ = rawQ.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanQ || searchQueries.length >= 4) return;
        const qKey = cleanQ.toLowerCase();
        if (seenQueryKeys.has(qKey)) return;
        seenQueryKeys.add(qKey);
        searchQueries.push(cleanQ);
      };
      if (input.query) {
        pushSearchQuery(input.query);
      }
      if (Array.isArray(input.queries)) {
        for (const qItem of input.queries) {
          pushSearchQuery(qItem);
        }
      }

      const explicitRawUrls: string[] = [];
      if (Array.isArray(input.urls)) {
        for (const item of input.urls) {
          if (typeof item === 'string' && item.trim()) {
            explicitRawUrls.push(item.trim());
          }
        }
      }
      if (input.url && input.url.trim()) {
        if (explicitRawUrls.length === 0) {
          explicitRawUrls.push(input.url.trim());
        } else if (!explicitRawUrls.includes(input.url.trim())) {
          explicitRawUrls.unshift(input.url.trim());
        }
      }

      const searchTargetUrls: string[] = [];
      for (const q of searchQueries) {
        const searchUrl = buildReflexSearchUrl(q, deps.searchBaseUrl);
        if (searchUrl) {
          searchTargetUrls.push(searchUrl);
        }
      }

      if (searchTargetUrls.length > 0 || explicitRawUrls.length > 0) {
        stopActiveKeyBurst();
        lastFocusedKeyTargetId = null;
        const normalizedUrls: string[] = [];
        const seenNormalized = new Set<string>();
        const pushNormalized = (norm: string | null) => {
          if (!norm || normalizedUrls.length >= 6) return;
          const key = normalizeComparableUrl(norm);
          if (seenNormalized.has(key)) return;
          seenNormalized.add(key);
          normalizedUrls.push(norm);
        };
        for (const sUrl of searchTargetUrls) {
          pushNormalized(sUrl);
        }
        for (const candidateRaw of explicitRawUrls.slice(0, 6)) {
          pushNormalized(normalizeReflexUrl(candidateRaw));
        }
        if (normalizedUrls.length === 0) {
          return {
            ok: false,
            actionSeq,
            error: 'invalid_or_disallowed_url',
            elapsedMs: Date.now() - startedAt,
          };
        }

        const openSingleUrlTarget = async (
          normalizedUrl: string,
          opts: { replaceActive: boolean; background: boolean },
        ): Promise<
          | {
              ok: true;
              targetId?: string;
              previousUrl?: string;
              mode: 'fast_navigate' | 'new_tab' | 'reuse_tab' | 'cold_launch';
            }
          | { ok: false; error: string }
        > => {
          const cdpBackend = resolveCdpBackend();
          if (cdpBackend) {
            const targetsRes = await runCdpTargets(cdpBackend.cdpTargets);
            if (!targetsRes.ok && targetsRes.timedOut) {
              return {
                ok: false,
                error: redactSecretText(targetsRes.error),
              };
            }
            const existingTargets = targetsRes.ok ? targetsRes.targets : [];
            const pageTargets = existingTargets.filter(
              (t) =>
                t.type === 'page' &&
                !t.url.startsWith('devtools://') &&
                !t.url.startsWith('chrome-extension://'),
            );
            const targetNormKey = normalizeComparableUrl(normalizedUrl);
            const exactExisting = pageTargets.find(
              (t) => !isBlankOrNewTabPageUrl(t.url) && normalizeComparableUrl(t.url) === targetNormKey,
            );
            if (exactExisting) {
              if (!opts.background) {
                await cdpBackend.activateTab(exactExisting.targetId);
              }
              return {
                ok: true,
                targetId: exactExisting.targetId,
                previousUrl: exactExisting.url,
                mode: 'reuse_tab',
              };
            }

            const blankExisting = pageTargets.find((t) => isBlankOrNewTabPageUrl(t.url));
            const primary = pickActiveOrPrimaryPageTarget(
              pageTargets,
              cdpBackend.getActiveTabId(),
            );
            const reusableTarget = opts.replaceActive ? primary : blankExisting;

            if (reusableTarget) {
              if (!opts.background) {
                await cdpBackend.activateTab(reusableTarget.targetId);
              }
              const navOutcome = await racePageNavigate(
                cdpBackend.cdpCommand,
                normalizedUrl,
                reusableTarget.targetId,
                650,
              );
              if (navOutcome.kind === 'done') {
                if (!navOutcome.res.ok) {
                  return {
                    ok: false,
                    error: redactSecretText(navOutcome.res.error ?? 'navigation_failed'),
                  };
                }
                if (navOutcome.res.result?.errorText) {
                  return {
                    ok: false,
                    error: redactSecretText(navOutcome.res.result.errorText),
                  };
                }
              }
              if (!opts.background && cdpBackend.kind === 'vm') {
                void focusAndMaximizeWaylandChromium();
              }
              return {
                ok: true,
                targetId: reusableTarget.targetId,
                previousUrl: reusableTarget.url,
                mode: 'fast_navigate',
              };
            }

            // A real webpage is already open: grow a new Niri column to the right instead of overwriting!
            if (primary) {
              if (deps.hostBrowser?.isEnabled()) {
                if (typeof deps.hostBrowser.openTab === 'function') {
                  const tabRes = await deps.hostBrowser.openTab(
                    normalizedUrl,
                    opts.background ? { background: true } : undefined,
                  );
                  if (tabRes && !tabRes.ok) {
                    return {
                      ok: false,
                      error: redactSecretText(tabRes.error ?? 'browser_launch_failed'),
                    };
                  }
                  return {
                    ok: true,
                    targetId:
                      tabRes?.tab?.targetId ??
                      tabRes?.tab?.id ??
                      (!opts.background ? (tabRes?.activeTabId ?? undefined) : undefined),
                    mode: 'new_tab',
                  };
                }
                const launched = await deps.hostBrowser.launchApp('chromium', [normalizedUrl]);
                if (launched && !launched.ok) {
                  return {
                    ok: false,
                    error: redactSecretText(launched.error ?? 'browser_launch_failed'),
                  };
                }
                return {
                  ok: true,
                  targetId: launched?.targetId,
                  mode: 'new_tab',
                };
              }

              const createRes = await runCdpCommand<{ targetId?: string }>(
                cdpBackend.cdpCommand,
                'Target.createTarget',
                opts.background
                  ? { url: normalizedUrl, background: true }
                  : { url: normalizedUrl },
              );
              if (!createRes.ok && isCdpTimeoutError(createRes.error)) {
                return {
                  ok: false,
                  error: redactSecretText(createRes.error ?? 'cdp_timeout'),
                };
              }
              const createdTid =
                createRes.ok && typeof createRes.result?.targetId === 'string'
                  ? createRes.result.targetId.trim()
                  : '';
              if (createdTid) {
                if (!opts.background) {
                  void runCdpCommand(cdpBackend.cdpCommand, 'Target.activateTarget', {
                    targetId: createdTid,
                  });
                  void runCdpCommand(cdpBackend.cdpCommand, 'Page.bringToFront', {}, createdTid);
                  if (cdpBackend.kind === 'vm') {
                    void focusAndMaximizeWaylandChromium();
                  }
                }
                return {
                  ok: true,
                  targetId: createdTid,
                  mode: 'new_tab',
                };
              }

              // Fallback when a minimal CDP mock does not implement Target.createTarget
              const navOutcome = await racePageNavigate(
                cdpBackend.cdpCommand,
                normalizedUrl,
                primary.targetId,
                650,
              );
              if (navOutcome.kind === 'done') {
                if (!navOutcome.res.ok) {
                  return {
                    ok: false,
                    error: redactSecretText(navOutcome.res.error ?? 'navigation_failed'),
                  };
                }
                if (navOutcome.res.result?.errorText) {
                  return {
                    ok: false,
                    error: redactSecretText(navOutcome.res.result.errorText),
                  };
                }
              }
              return {
                ok: true,
                targetId: primary.targetId,
                previousUrl: primary.url,
                mode: 'fast_navigate',
              };
            }
          }

          // Cold browser launch
          if (deps.hostBrowser?.isEnabled()) {
            if (typeof deps.hostBrowser.openTab === 'function') {
              const tabRes = await deps.hostBrowser.openTab(
                normalizedUrl,
                opts.background ? { background: true } : undefined,
              );
              if (tabRes && !tabRes.ok) {
                return {
                  ok: false,
                  error: redactSecretText(tabRes.error ?? 'browser_launch_failed'),
                };
              }
              return {
                ok: true,
                targetId:
                  tabRes?.tab?.targetId ??
                  tabRes?.tab?.id ??
                  (tabRes?.activeTabId ?? undefined),
                mode: 'cold_launch',
              };
            }
            const launched = await deps.hostBrowser.launchApp('chromium', [normalizedUrl]);
            if (launched && !launched.ok) {
              return {
                ok: false,
                error: redactSecretText(launched.error ?? 'browser_launch_failed'),
              };
            }
            return {
              ok: true,
              targetId: launched?.targetId,
              mode: 'cold_launch',
            };
          }

          if (deps.vm) {
            deps.hostBrowser?.markWaylandActive?.();
            const launched = await deps.vm.launchApp('chromium', [normalizedUrl]);
            if (!launched.ok) {
              return {
                ok: false,
                error: redactSecretText(launched.error ?? 'browser_launch_failed'),
              };
            }
            if (!opts.background) {
              void focusAndMaximizeWaylandChromium();
            }
            return {
              ok: true,
              targetId: launched.targetId,
              mode: 'cold_launch',
            };
          }

          return {
            ok: false,
            error: 'browser_runtime_unavailable',
          };
        };

        const pollPageSummary = async (
          initialTargetId: string | undefined,
          normalizedUrl: string,
          previousUrl: string | undefined,
          pollDeadline: number,
        ): Promise<{
          targetId?: string;
          url: string;
          pageTitle: string;
          topHeadlinesOrTextPreview: string[];
          organicLinks?: string[];
        }> => {
          let targetId = initialTargetId;
          let rawSummary: RawDomPageSummary | null = null;
          const activeCdp = resolveCdpBackend();
          if (activeCdp) {
            do {
              if (!targetId) {
                const latestRes = await runCdpTargets(activeCdp.cdpTargets);
                const latestTargets = latestRes.ok ? latestRes.targets : [];
                const matched = latestTargets.find(
                  (t) =>
                    t.type === 'page' &&
                    normalizeComparableUrl(t.url) === normalizeComparableUrl(normalizedUrl),
                );
                targetId = (
                  matched ?? pickActiveOrPrimaryPageTarget(latestTargets, activeCdp.getActiveTabId())
                )?.targetId;
              }
              if (targetId || activeCdp.kind === 'host-browser') {
                const candidate = await evalCdpJson<RawDomPageSummary>(
                  activeCdp.cdpCommand,
                  READ_PAGE_SUMMARY_EXPR,
                  targetId,
                );
                if (candidate) {
                  rawSummary = candidate;
                  if (isDomPageSummaryReady(candidate, normalizedUrl, previousUrl)) {
                    break;
                  }
                }
              }
              if (Date.now() + 45 >= pollDeadline) break;
              await sleep(45);
            } while (Date.now() < pollDeadline);
          }

          const clean = sanitizeCompactPageSummary(rawSummary);
          const topHeadlinesOrTextPreview =
            clean.topItems.length > 0
              ? clean.topItems
              : clean.headings.length > 0
                ? clean.headings
                : clean.textPreview
                  ? [clean.textPreview]
                  : [];

          return {
            ...(targetId ? { targetId } : {}),
            url: clean.url || normalizedUrl,
            pageTitle: clean.title,
            topHeadlinesOrTextPreview,
            ...(clean.organicLinks.length > 0 ? { organicLinks: clean.organicLinks } : {}),
          };
        };

        const navigateTargetInPlace = async (
          targetId: string | undefined,
          nextUrl: string,
        ): Promise<boolean> => {
          if (!targetId) return false;
          if (deps.hostBrowser?.isEnabled() && typeof deps.hostBrowser.navigateTab === 'function') {
            const navRes = await deps.hostBrowser.navigateTab(targetId, nextUrl).catch(() => null);
            return Boolean(navRes?.ok);
          }
          const cdpBackend = resolveCdpBackend();
          if (!cdpBackend) return false;
          const navOutcome = await racePageNavigate(
            cdpBackend.cdpCommand,
            nextUrl,
            targetId,
            750,
          );
          if (navOutcome.kind === 'done') {
            return Boolean(navOutcome.res.ok && !navOutcome.res.result?.errorText);
          }
          return true;
        };

        const closeTargetInPlace = async (targetId: string | undefined): Promise<void> => {
          if (!targetId) return;
          if (deps.hostBrowser?.isEnabled() && typeof deps.hostBrowser.closeTab === 'function') {
            await deps.hostBrowser.closeTab(targetId).catch(() => null);
            return;
          }
          const cdpBackend = resolveCdpBackend();
          if (cdpBackend) {
            await runCdpCommand(cdpBackend.cdpCommand, 'Target.closeTarget', { targetId });
          }
        };

        const rootHostKey = (rawUrl: string): string => {
          try {
            return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
          } catch {
            return '';
          }
        };

        if (normalizedUrls.length === 1) {
          const singleUrl = normalizedUrls[0]!;
          const opened = await openSingleUrlTarget(singleUrl, {
            replaceActive: input.replaceActive === true,
            background: false,
          });
          if (!opened.ok) {
            return {
              ok: false,
              actionSeq,
              error: opened.error,
              elapsedMs: Date.now() - startedAt,
            };
          }

          const singlePollBudgetMs = isSearchEnginePageUrl(singleUrl) ? 3_000 : 860;
          const summary = await pollPageSummary(
            opened.targetId,
            singleUrl,
            opened.previousUrl,
            Date.now() + singlePollBudgetMs,
          );

          // Single-query search auto-penetration: replace the raw SERP tab in-place with ONE clean,
          // authoritative organic destination (auto-skipping anti-bot/CAPTCHA walls up to 3 candidates)
          // instead of flooding the Spatial Canvas with 3 tabs or broken slider-verification pages.
          if (
            isSearchEnginePageUrl(singleUrl) &&
            input.replaceActive !== true &&
            summary.organicLinks &&
            summary.organicLinks.length > 0
          ) {
            const candidateOrganic = summary.organicLinks.slice(0, 3);
            const serpTargetId = summary.targetId ?? opened.targetId;
            if (serpTargetId) {
              let bestResolved: {
                targetId?: string;
                url: string;
                pageTitle: string;
                topHeadlinesOrTextPreview: string[];
                organicLinks?: string[];
              } | null = null;
              let selectedCandidateUrl = '';
              let prevUrlForNav = summary.url;
              for (const candidateUrl of candidateOrganic) {
                const replaced = await navigateTargetInPlace(serpTargetId, candidateUrl);
                if (!replaced) continue;
                const resolved = await pollPageSummary(
                  serpTargetId,
                  candidateUrl,
                  prevUrlForNav,
                  Date.now() + 900,
                );
                prevUrlForNav = resolved.url || candidateUrl;
                if (!isAntiBotOrCaptchaSummary(resolved)) {
                  bestResolved = resolved;
                  selectedCandidateUrl = candidateUrl;
                  break;
                }
                if (!bestResolved) {
                  bestResolved = resolved;
                  selectedCandidateUrl = candidateUrl;
                }
              }
              if (bestResolved) {
                const finalUrl = isSearchEnginePageUrl(bestResolved.url)
                  ? selectedCandidateUrl || bestResolved.url
                  : bestResolved.url || selectedCandidateUrl;
                await notifyVisualMutation();
                return {
                  ok: true,
                  actionSeq,
                  mode: 'search_primary_source',
                  ...(searchQueries[0] ? { query: searchQueries[0] } : {}),
                  elapsedMs: Date.now() - startedAt,
                  ...(bestResolved.targetId ? { targetId: bestResolved.targetId } : {}),
                  url: finalUrl,
                  pageTitle: bestResolved.pageTitle,
                  topHeadlinesOrTextPreview:
                    bestResolved.topHeadlinesOrTextPreview.length > 0
                      ? bestResolved.topHeadlinesOrTextPreview
                      : summary.topHeadlinesOrTextPreview,
                  discoveredUrls: [selectedCandidateUrl || finalUrl],
                  sources: [{ ...bestResolved, url: finalUrl }],
                };
              }
            }
          }

          await notifyVisualMutation();

          return {
            ok: true,
            actionSeq,
            mode: opened.mode,
            ...(searchQueries.length === 1 ? { query: searchQueries[0] } : {}),
            elapsedMs: Date.now() - startedAt,
            ...(summary.targetId ? { targetId: summary.targetId } : {}),
            url: summary.url,
            pageTitle: summary.pageTitle,
            topHeadlinesOrTextPreview: summary.topHeadlinesOrTextPreview,
          };
        }

        // Concurrent Multi-Source Opening (`urls.length >= 2`):
        // Activate only the primary first source (`idx === 0`) and open 2nd+ sources in background (`background: true`)
        // so sibling cards populate side-by-side on the Spatial Canvas with zero focus thrashing or strobe-flashing!
        const openedSlots: Array<{
          url: string;
          targetId?: string;
          previousUrl?: string;
        }> = [];
        let firstError: string | null = null;

        // Open lead source (`idx === 0`) first so cold browser launch never races, then open 2nd+ sources concurrently!
        const firstUrl = normalizedUrls[0]!;
        const firstOpened = await openSingleUrlTarget(firstUrl, {
          replaceActive: input.replaceActive === true,
          background: false,
        });
        if (firstOpened.ok) {
          openedSlots.push({
            url: firstUrl,
            targetId: firstOpened.targetId,
            previousUrl: firstOpened.previousUrl,
          });
        } else {
          firstError = firstOpened.error;
        }

        if (normalizedUrls.length > 1) {
          const restResults = await Promise.all(
            normalizedUrls.slice(1).map(async (u) => ({
              u,
              opened: await openSingleUrlTarget(u, {
                replaceActive: false,
                background: true,
              }),
            })),
          );
          for (const { u, opened } of restResults) {
            if (opened.ok) {
              openedSlots.push({
                url: u,
                targetId: opened.targetId,
                previousUrl: opened.previousUrl,
              });
            } else if (!firstError) {
              firstError = opened.error;
            }
          }
        }

        if (openedSlots.length === 0) {
          return {
            ok: false,
            actionSeq,
            error: firstError ?? 'navigation_failed',
            elapsedMs: Date.now() - startedAt,
          };
        }

        const hasSearchTarget = openedSlots.some((s) => isSearchEnginePageUrl(s.url));
        const sharedDeadline = Date.now() + (hasSearchTarget ? 3_000 : 1_050);
        const initialSources = await Promise.all(
          openedSlots.map((slot) =>
            pollPageSummary(slot.targetId, slot.url, slot.previousUrl, sharedDeadline),
          ),
        );

        // Multi-query SERP auto-penetration: never leave raw DuckDuckGo/search-engine pages sitting
        // on the Spatial Canvas — navigate each SERP slot in-place into its highest-ranked real article!
        const finalSources = [...initialSources];
        const discoveredUrls: string[] = [];
        if (hasSearchTarget) {
          const usedHosts = new Set<string>();
          for (const src of initialSources) {
            if (!isSearchEnginePageUrl(src.url)) {
              const hk = rootHostKey(src.url);
              if (hk) usedHosts.add(hk);
            }
          }

          const pooledOrganicLinks: string[] = [];
          for (const src of initialSources) {
            for (const link of src.organicLinks ?? []) {
              pooledOrganicLinks.push(link);
            }
          }

          const takeNextFreshOrganic = (preferred: readonly string[] | undefined): string | null => {
            for (const candidate of [...(preferred ?? []), ...pooledOrganicLinks]) {
              const hk = rootHostKey(candidate);
              if (!hk || usedHosts.has(hk)) continue;
              usedHosts.add(hk);
              return candidate;
            }
            return null;
          };

          const replacedSlots: Array<{
            sourceIndex: number;
            url: string;
            targetId?: string;
            previousUrl?: string;
          }> = [];
          const extraSlots: Array<{
            url: string;
            targetId?: string;
            previousUrl?: string;
          }> = [];

          const plannedNavs: Array<{
            sourceIndex: number;
            nextRealUrl: string;
            tid: string;
            prevUrl: string;
          }> = [];
          for (let i = 0; i < initialSources.length; i += 1) {
            const src = initialSources[i]!;
            const slot = openedSlots[i]!;
            if (!isSearchEnginePageUrl(slot.url) && !isSearchEnginePageUrl(src.url)) {
              continue;
            }
            const nextRealUrl = takeNextFreshOrganic(src.organicLinks);
            const tid = src.targetId ?? slot.targetId;
            if (!nextRealUrl || !tid) continue;
            plannedNavs.push({
              sourceIndex: i,
              nextRealUrl,
              tid,
              prevUrl: src.url,
            });
          }

          const plannedBonusUrl =
            finalSources.length < 3 ? takeNextFreshOrganic(undefined) : null;

          const [navOutcomes, bonusOpened] = await Promise.all([
            Promise.all(
              plannedNavs.map(async (plan) => ({
                plan,
                navOk: await navigateTargetInPlace(plan.tid, plan.nextRealUrl),
              })),
            ),
            plannedBonusUrl
              ? openSingleUrlTarget(plannedBonusUrl, {
                  replaceActive: false,
                  background: true,
                })
              : Promise.resolve(null),
          ]);

          for (const { plan, navOk } of navOutcomes) {
            if (navOk) {
              discoveredUrls.push(plan.nextRealUrl);
              replacedSlots.push({
                sourceIndex: plan.sourceIndex,
                url: plan.nextRealUrl,
                targetId: plan.tid,
                previousUrl: plan.prevUrl,
              });
            }
          }

          if (plannedBonusUrl && bonusOpened?.ok) {
            discoveredUrls.push(plannedBonusUrl);
            extraSlots.push({
              url: plannedBonusUrl,
              targetId: bonusOpened.targetId,
              previousUrl: bonusOpened.previousUrl,
            });
          }

          if (replacedSlots.length > 0 || extraSlots.length > 0) {
            const realDeadline = Date.now() + 760;
            const [replacedSummaries, extraSummaries] = await Promise.all([
              Promise.all(
                replacedSlots.map((r) =>
                  pollPageSummary(r.targetId, r.url, r.previousUrl, realDeadline),
                ),
              ),
              Promise.all(
                extraSlots.map((e) =>
                  pollPageSummary(e.targetId, e.url, e.previousUrl, realDeadline),
                ),
              ),
            ]);
            for (let ri = 0; ri < replacedSlots.length; ri += 1) {
              const rSlot = replacedSlots[ri]!;
              const nextSum = replacedSummaries[ri]!;
              const prevSerp = initialSources[rSlot.sourceIndex]!;
              finalSources[rSlot.sourceIndex] = {
                ...nextSum,
                topHeadlinesOrTextPreview:
                  nextSum.topHeadlinesOrTextPreview.length > 0
                    ? nextSum.topHeadlinesOrTextPreview
                    : prevSerp.topHeadlinesOrTextPreview,
              };
            }
            finalSources.push(...extraSummaries);
          }

          // Guarantee zero leftover raw DuckDuckGo/search-engine cards lingering alongside real destination pages
          const hasAnyRealDestination = finalSources.some((s) => !isSearchEnginePageUrl(s.url));
          if (hasAnyRealDestination) {
            const cleanedSources: typeof finalSources = [];
            const closeTasks: Promise<void>[] = [];
            for (let i = 0; i < finalSources.length; i += 1) {
              const item = finalSources[i]!;
              if (isSearchEnginePageUrl(item.url)) {
                const leftoverTid = item.targetId ?? openedSlots[i]?.targetId;
                closeTasks.push(closeTargetInPlace(leftoverTid));
                continue;
              }
              cleanedSources.push(item);
            }
            if (closeTasks.length > 0) {
              await Promise.all(closeTasks);
            }
            if (cleanedSources.length > 0) {
              finalSources.length = 0;
              finalSources.push(...cleanedSources);
            }
          }
        }

        await notifyVisualMutation();
        const lead = finalSources[0]!;
        return {
          ok: true,
          actionSeq,
          mode: 'multi_source_parallel',
          ...(searchQueries.length > 0 ? { queries: searchQueries } : {}),
          ...(discoveredUrls.length > 0 ? { discoveredUrls } : {}),
          elapsedMs: Date.now() - startedAt,
          url: lead.url,
          pageTitle: lead.pageTitle,
          topHeadlinesOrTextPreview: lead.topHeadlinesOrTextPreview,
          sources: finalSources,
        };
      }

      const rawApp = (input.app ?? '').trim();
      if (!rawApp) {
        return {
          ok: false,
          actionSeq,
          error: 'missing_url_or_app',
          elapsedMs: Date.now() - startedAt,
        };
      }

      const resolvedApp = resolveReflexAppId(rawApp);
      if (resolvedApp === 'chromium' && deps.hostBrowser?.isEnabled()) {
        const res = await deps.hostBrowser.launchApp('chromium');
        if (res && !res.ok) {
          return {
            ok: false,
            actionSeq,
            app: 'chromium',
            error: redactSecretText(res.error ?? 'launch_failed'),
            elapsedMs: Date.now() - startedAt,
          };
        }
        await notifyVisualMutation();
        return {
          ok: true,
          actionSeq,
          app: 'chromium',
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (!deps.vm) {
        return {
          ok: false,
          actionSeq,
          app: resolvedApp,
          error: 'vm_unavailable',
          elapsedMs: Date.now() - startedAt,
        };
      }

      deps.hostBrowser?.markWaylandActive?.();
      let res = await deps.vm.launchApp(resolvedApp);
      if (!res.ok && resolvedApp !== rawApp.toLowerCase()) {
        res = await deps.vm.launchApp(rawApp.toLowerCase());
      }
      await notifyVisualMutation();
      setTimeout(() => {
        void notifyVisualMutation();
      }, 220).unref?.();

      return {
        ok: res.ok,
        actionSeq,
        app: res.app ?? resolvedApp,
        alreadyRunning: Boolean(res.alreadyRunning),
        elapsedMs: Date.now() - startedAt,
        ...(res.error ? { error: redactSecretText(res.error) } : {}),
      };
    },

    async browserAction(input: GeminiLiveBrowserActionInput): Promise<Record<string, unknown>> {
      const startedAt = Date.now();
      const actionSeq = ++actionCounter;
      if (isExplicitPrivacyTakeoverActive(deps.arbiter)) {
        return {
          ok: false,
          code: 'HUMAN_IN_CONTROL',
          error: 'HUMAN_IN_CONTROL',
        };
      }

      if (input.action === 'close') {
        stopActiveKeyBurst();
        lastFocusedKeyTargetId = null;
        if (deps.hostBrowser?.isRunning()) {
          const activeId = deps.hostBrowser.getActiveTabId?.() || '';
          if (activeId && typeof deps.hostBrowser.closeTab === 'function') {
            await deps.hostBrowser.closeTab(activeId).catch(() => null);
          } else if (typeof deps.hostBrowser.closeAll === 'function') {
            await deps.hostBrowser.closeAll().catch(() => null);
          } else {
            const hbTargets = await runCdpTargets(deps.hostBrowser.cdpTargets);
            const fallbackId = hbTargets.ok
              ? pickActiveOrPrimaryPageTarget(hbTargets.targets, activeId)?.targetId
              : undefined;
            if (fallbackId) {
              await runCdpCommand(deps.hostBrowser.cdpCommand, 'Target.closeTarget', {
                targetId: fallbackId,
              });
            }
          }
          void notifyVisualMutation();
          return {
            ok: true,
            actionSeq,
            action: 'close',
            closed: true,
            elapsedMs: Date.now() - startedAt,
          };
        }
        const closeCdpBackend = resolveCdpBackend();
        if (closeCdpBackend) {
          const closeTargets = await runCdpTargets(closeCdpBackend.cdpTargets);
          const closeTargetId = closeTargets.ok
            ? pickActiveOrPrimaryPageTarget(closeTargets.targets, closeCdpBackend.getActiveTabId())
                ?.targetId
            : undefined;
          if (closeTargetId) {
            await runCdpCommand(closeCdpBackend.cdpCommand, 'Target.closeTarget', {
              targetId: closeTargetId,
            });
            void notifyVisualMutation();
            return {
              ok: true,
              actionSeq,
              action: 'close',
              closed: true,
              elapsedMs: Date.now() - startedAt,
            };
          }
        }
        const shadow = deps.getShadow?.();
        if (shadow) {
          await shadow.pointerAction({ action: 'key', key: 'Alt+F4' }).catch(() => undefined);
          void notifyVisualMutation();
          return {
            ok: true,
            actionSeq,
            action: 'close',
            closed: true,
            elapsedMs: Date.now() - startedAt,
          };
        }
        return {
          ok: false,
          actionSeq,
          action: 'close',
          error: 'no_active_window',
          elapsedMs: Date.now() - startedAt,
        };
      }

      const cdpBackend = resolveCdpBackend();
      if (!cdpBackend) {
        return {
          ok: false,
          actionSeq,
          action: input.action,
          error: 'cdp_unavailable',
          elapsedMs: Date.now() - startedAt,
        };
      }

      const targetsRes = await runCdpTargets(cdpBackend.cdpTargets);
      if (!targetsRes.ok && targetsRes.timedOut) {
        return {
          ok: false,
          actionSeq,
          action: input.action,
          error: redactSecretText(targetsRes.error),
          elapsedMs: Date.now() - startedAt,
        };
      }
      const targets = targetsRes.ok ? targetsRes.targets : [];
      const targetId = pickActiveOrPrimaryPageTarget(
        targets,
        cdpBackend.getActiveTabId(),
      )?.targetId;

      if (input.action === 'read_page') {
        const [raw, interactive] = await Promise.all([
          evalCdpJson<RawDomPageSummary>(
            cdpBackend.cdpCommand,
            READ_PAGE_SUMMARY_EXPR,
            targetId,
          ),
          probeInteractivePage(cdpBackend.cdpCommand, targetId),
        ]);
        if (!raw) {
          return {
            ok: false,
            actionSeq,
            action: 'read_page',
            error: 'no_active_page',
            elapsedMs: Date.now() - startedAt,
          };
        }
        const clean = sanitizeCompactPageSummary(raw);
        const grounded = formatGroundedProbeFields(null, interactive);
        delete grounded.uiChanged;
        return {
          ok: true,
          actionSeq,
          action: 'read_page',
          elapsedMs: Date.now() - startedAt,
          url: clean.url,
          title: clean.title,
          headings: clean.headings,
          topItems: clean.topItems,
          ...(clean.textPreview ? { textPreview: clean.textPreview } : {}),
          ...grounded,
        };
      }

      if (input.action === 'scroll') {
        const dir = input.direction === 'up' ? 'up' : 'down';
        const mag = Math.max(40, Math.min(4_000, Math.round(input.amount || 560)));
        const delta = dir === 'up' ? -mag : mag;
        const vp = deps.hostBrowser?.getStatus?.()?.viewport;
        const wheelX = vp && vp.width > 0 ? Math.round(vp.width * 0.5) : 640;
        const wheelY = vp && vp.height > 0 ? Math.round(vp.height * 0.5) : 400;
        emitPointer({
          summary: isZhUi()
            ? dir === 'up'
              ? '向上滚动浏览'
              : '向下滚动浏览'
            : dir === 'up'
              ? 'Scrolling up'
              : 'Scrolling down',
          tool: 'ui_pointer',
          windowKey: 'host-browser',
          kind: 'scroll',
          x: wheelX,
          y: wheelY,
          to: { x: wheelX, y: wheelY },
          deltaY: delta,
          durationMs: 650,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(targetId ? { targetId } : {}),
        });
        // Capture pre-scroll positions (window + any inner scrollable container under viewport center)
        const preScroll = await evalCdpJson<{
          winY: number;
          innerTop: number;
          hasInner: boolean;
        }>(
          cdpBackend.cdpCommand,
          `(() => {
            const findScrollable = (x, y) => {
              let el = document.elementFromPoint(x, y);
              while (el && el !== document.body && el !== document.documentElement) {
                const cs = window.getComputedStyle(el);
                const ov = cs.overflowY || '';
                if ((ov === 'auto' || ov === 'scroll' || ov === 'overlay') && el.scrollHeight > el.clientHeight + 4) {
                  return el;
                }
                el = el.parentElement;
              }
              return null;
            };
            const inner = findScrollable(${wheelX}, ${wheelY});
            return {
              winY: Math.round(window.scrollY || 0),
              innerTop: inner ? Math.round(inner.scrollTop || 0) : 0,
              hasInner: Boolean(inner),
            };
          })()`,
          targetId,
        ).catch(() => null);
        // Dispatch real CDP mouseWheel (handles inner SPA scroll containers + wheel listeners natively)
        await runCdpCommand(
          cdpBackend.cdpCommand,
          'Input.dispatchMouseEvent',
          { type: 'mouseWheel', x: wheelX, y: wheelY, deltaX: 0, deltaY: delta },
          targetId,
        );
        const prevWinY = preScroll?.winY ?? 0;
        const prevInnerTop = preScroll?.innerTop ?? 0;
        const scrollExpr = `(() => {
          const findScrollable = (x, y) => {
            let el = document.elementFromPoint(x, y);
            while (el && el !== document.body && el !== document.documentElement) {
              const cs = window.getComputedStyle(el);
              const ov = cs.overflowY || '';
              if ((ov === 'auto' || ov === 'scroll' || ov === 'overlay') && el.scrollHeight > el.clientHeight + 4) {
                return el;
              }
              el = el.parentElement;
            }
            return null;
          };
          const inner = findScrollable(${wheelX}, ${wheelY});
          const curWinY = Math.round(window.scrollY || 0);
          const curInnerTop = inner ? Math.round(inner.scrollTop || 0) : 0;
          let moved = curWinY !== ${prevWinY} || (Boolean(inner) && curInnerTop !== ${prevInnerTop});
          if (!moved) {
            if (inner) {
              const beforeIn = Math.round(inner.scrollTop || 0);
              inner.scrollBy({ top: ${delta}, behavior: 'instant' });
              moved = Math.round(inner.scrollTop || 0) !== beforeIn;
            }
            if (!moved) {
              window.scrollBy({ top: ${delta}, behavior: 'instant' });
            }
          }
          const finalWinY = Math.round(window.scrollY || 0);
          const finalInnerTop = inner ? Math.round(inner.scrollTop || 0) : 0;
          const useInner = Boolean(inner) && finalInnerTop !== ${prevInnerTop};
          return {
            url: location.href || '',
            title: String(document.title || '').replace(/\\s+/g, ' ').trim().slice(0, 160),
            prevScrollY: useInner ? ${prevInnerTop} : ${prevWinY},
            scrollY: useInner ? finalInnerTop : finalWinY,
            maxScrollY: useInner && inner
              ? Math.max(0, Math.round(inner.scrollHeight - inner.clientHeight))
              : Math.max(0, Math.round((document.documentElement?.scrollHeight || 0) - window.innerHeight)),
          };
        })()`;
        const scrolled = await evalCdpJson<{
          url: string;
          title: string;
          prevScrollY?: number;
          scrollY: number;
          maxScrollY: number;
        }>(cdpBackend.cdpCommand, scrollExpr, targetId);
        void notifyVisualMutation();
        if (!scrolled) {
          return {
            ok: false,
            actionSeq,
            action: 'scroll',
            error: 'scroll_eval_failed',
            elapsedMs: Date.now() - startedAt,
          };
        }
        const uiChanged =
          typeof scrolled.prevScrollY === 'number'
            ? scrolled.scrollY !== scrolled.prevScrollY
            : true;
        return {
          ok: true,
          actionSeq,
          action: 'scroll',
          direction: dir,
          scrollY: scrolled.scrollY,
          maxScrollY: scrolled.maxScrollY,
          uiChanged,
          url: redactSecretText(scrolled.url).slice(0, 320),
          title: redactSecretText(scrolled.title).slice(0, 160),
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (input.action === 'click_text') {
        stopActiveKeyBurst();
        lastFocusedKeyTargetId = null;
        const query = (input.text ?? '').trim();
        if (!query) {
          return {
            ok: false,
            actionSeq,
            action: 'click_text',
            error: 'missing_text',
            elapsedMs: Date.now() - startedAt,
          };
        }

        const beforeProbe = await probeInteractivePage(cdpBackend.cdpCommand, targetId);
        void runCdpCommand(cdpBackend.cdpCommand, 'Page.bringToFront', {}, targetId);

        const resolveExpr = `((needleRaw) => {
          const cleanStr = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
          const normStr = (s) =>
            cleanStr(s)
              .toLowerCase()
              .replace(/^[^\\p{L}\\p{N}]+|[^\\p{L}\\p{N}]+$/gu, '')
              .replace(/\\s+/g, ' ')
              .trim();
          const needle = cleanStr(needleRaw).toLowerCase();
          const needleNorm = normStr(needleRaw);
          if (!needle && !needleNorm) return { found: false };
          const isVisible = (el) => {
            if (!el || typeof el.getBoundingClientRect !== 'function') return false;
            if (el.disabled === true || el.getAttribute?.('aria-disabled') === 'true') return false;
            const r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) return false;
            const st = window.getComputedStyle(el);
            return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || '1') > 0.04;
          };
          const isInModalOrOverlay = (el) => {
            if (el.closest('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')) return true;
            let p = el;
            for (let i = 0; i < 8 && p && p !== document.body; i += 1) {
              if (p.matches('header, nav, footer, aside')) return false;
              const st = window.getComputedStyle(p);
              const z = parseInt(st.zIndex || '0', 10);
              const isOverlayBg =
                (st.backdropFilter && st.backdropFilter !== 'none') ||
                /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0?\.[1-9]\d*\s*\)/.test(st.backgroundColor || '');
              if (st.position === 'fixed' && z >= 5) return true;
              if (st.position === 'absolute' && (z >= 10 || isOverlayBg)) return true;
              p = p.parentElement;
            }
            return false;
          };
          const isTopMostInViewport = (el, r) => {
            if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) {
              return true;
            }
            const cx = Math.max(0, Math.min(window.innerWidth - 1, Math.round(r.left + r.width / 2)));
            const cy = Math.max(0, Math.min(window.innerHeight - 1, Math.round(r.top + r.height / 2)));
            const stack =
              typeof document.elementsFromPoint === 'function'
                ? document.elementsFromPoint(cx, cy)
                : [];
            const hit = stack[0] || null;
            if (!hit) return true;
            return hit === el || el.contains(hit) || hit.contains(el);
          };
          const primarySelector = 'button, [role="button"], input[type="submit"], input[type="button"], a, [role="link"], summary';
          const candidates = Array.from(document.querySelectorAll(primarySelector));
          for (const el of document.querySelectorAll('div, span, label')) {
            if (el.children.length > 2 || !isVisible(el)) continue;
            if (window.getComputedStyle(el).cursor === 'pointer') {
              candidates.push(el);
            }
          }
          let best = null;
          let bestScore = 999;
          let bestLabel = '';
          for (const el of candidates) {
            if (!isVisible(el)) continue;
            const rawLabel =
              el.innerText ||
              el.textContent ||
              el.getAttribute('aria-label') ||
              el.getAttribute('value') ||
              '';
            const label = cleanStr(rawLabel);
            if (!label || label.length > 140) continue;
            const lower = label.toLowerCase();
            const labelNorm = normStr(label);
            let rank = 99;
            if (lower === needle) rank = 0;
            else if (needleNorm && labelNorm === needleNorm) rank = 1;
            else if (lower.startsWith(needle) || (needleNorm && labelNorm.startsWith(needleNorm))) rank = 2;
            else if (lower.includes(needle) || (needleNorm && labelNorm.includes(needleNorm))) rank = 4;
            if (rank >= 99) continue;
            const inDialog = isInModalOrOverlay(el);
            const r = el.getBoundingClientRect();
            const topMost = isTopMostInViewport(el, r);
            const score = rank - (inDialog ? 10 : 0) + (topMost ? 0 : 50);
            if (score < bestScore) {
              best = el;
              bestScore = score;
              bestLabel = label;
              if (score <= -10) break;
            }
          }
          if (!best) return { found: false };
          best.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          const rect = best.getBoundingClientRect();
          const cx = Math.round(rect.left + rect.width / 2);
          const cy = Math.round(rect.top + rect.height / 2);
          return {
            found: true,
            matchedText: bestLabel.slice(0, 160),
            prevUrl: location.href || '',
            cx,
            cy,
            rectX: Math.round(rect.left),
            rectY: Math.round(rect.top),
            rectW: Math.round(rect.width),
            rectH: Math.round(rect.height),
          };
        })(${JSON.stringify(query)})`;

        const resolvedTarget = await evalCdpJson<{
          found: boolean;
          matchedText?: string;
          prevUrl?: string;
          cx?: number;
          cy?: number;
          rectX?: number;
          rectY?: number;
          rectW?: number;
          rectH?: number;
        }>(cdpBackend.cdpCommand, resolveExpr, targetId);

        if (!resolvedTarget?.found) {
          const grounded = formatGroundedProbeFields(null, beforeProbe);
          delete grounded.uiChanged;
          return {
            ok: false,
            actionSeq,
            action: 'click_text',
            error: 'target_text_not_found',
            elapsedMs: Date.now() - startedAt,
            ...grounded,
          };
        }

        const matchedLabel = resolvedTarget.matchedText ?? query;
        const commitment =
          input.confirm === true ? null : classifyIrreversibleControlCommitment(matchedLabel);
        if (commitment) {
          return {
            ok: false,
            actionSeq,
            action: 'click_text',
            error: 'confirmation_required',
            confirmationRequired: true,
            commitmentKind: commitment.kind,
            targetControl: redactSecretText(matchedLabel).slice(0, 140),
            consequence: commitment.consequence,
            elapsedMs: Date.now() - startedAt,
          };
        }

        const shortClickLabel = redactSecretText(matchedLabel).replace(/\s+/g, ' ').trim().slice(0, 26);
        emitPointer({
          summary: isZhUi() ? `点击「${shortClickLabel}」` : `Clicking "${shortClickLabel}"`,
          tool: 'ui_pointer',
          windowKey: 'host-browser',
          kind:
            typeof resolvedTarget.rectW === 'number' &&
            typeof resolvedTarget.rectH === 'number' &&
            resolvedTarget.rectW > 4 &&
            resolvedTarget.rectH > 4
              ? 'element'
              : 'click',
          x: resolvedTarget.rectX ?? resolvedTarget.cx ?? 640,
          y: resolvedTarget.rectY ?? resolvedTarget.cy ?? 320,
          ...(typeof resolvedTarget.rectW === 'number' ? { width: resolvedTarget.rectW } : {}),
          ...(typeof resolvedTarget.rectH === 'number' ? { height: resolvedTarget.rectH } : {}),
          ...(typeof resolvedTarget.cx === 'number' && typeof resolvedTarget.cy === 'number'
            ? { to: { x: resolvedTarget.cx, y: resolvedTarget.cy } }
            : {}),
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(targetId ? { targetId } : {}),
          durationMs: 2400,
        });

        await evalCdpJson(
          cdpBackend.cdpCommand,
          `((pt) => {
            const raw = document.elementFromPoint(pt.x, pt.y);
            const el = raw && typeof raw.closest === 'function'
              ? (raw.closest('button, a, [role="button"], [role="link"]') || raw)
              : raw;
            if (el && typeof el.click === 'function') el.click();
            return true;
          })(${JSON.stringify({ x: resolvedTarget.cx ?? 0, y: resolvedTarget.cy ?? 0 })})`,
          targetId,
        );
        const clicked = {
          found: true,
          clickedText: matchedLabel,
          prevUrl: resolvedTarget.prevUrl,
          cx: resolvedTarget.cx,
          cy: resolvedTarget.cy,
        };

        if (beforeProbe && settleDelayMs > 0) {
          await sleep(settleDelayMs);
        }

        let afterProbe = beforeProbe
          ? await probeInteractivePage(cdpBackend.cdpCommand, targetId)
          : null;

        // If synthetic `.click()` did not change UI (e.g. React/Canvas PointerEvent handler),
        // dispatch real CDP mouse press/release at `(cx, cy)` and re-probe!
        if (
          beforeProbe &&
          afterProbe &&
          beforeProbe.stateSig === afterProbe.stateSig &&
          typeof clicked.cx === 'number' &&
          typeof clicked.cy === 'number'
        ) {
          const fallbackClick = await dispatchCdpBatch(
            cdpBackend,
            [
              {
                method: 'Input.dispatchMouseEvent',
                params: { type: 'mouseMoved', x: clicked.cx, y: clicked.cy },
              },
              {
                method: 'Input.dispatchMouseEvent',
                params: {
                  type: 'mousePressed',
                  x: clicked.cx,
                  y: clicked.cy,
                  button: 'left',
                  clickCount: 1,
                },
              },
              {
                method: 'Input.dispatchMouseEvent',
                params: {
                  type: 'mouseReleased',
                  x: clicked.cx,
                  y: clicked.cy,
                  button: 'left',
                  clickCount: 1,
                },
              },
            ],
            targetId,
          );
          if (!fallbackClick.ok && isCdpTimeoutError(fallbackClick.error)) {
            return {
              ok: false,
              actionSeq,
              action: 'click_text',
              error: redactSecretText(fallbackClick.error ?? 'cdp_timeout'),
              elapsedMs: Date.now() - startedAt,
            };
          }
          if (settleDelayMs > 0) {
            await sleep(settleDelayMs);
          }
          afterProbe = await probeInteractivePage(cdpBackend.cdpCommand, targetId);
        }

        // Wait up to 320ms total if navigation is in progress
        let finalUrl = afterProbe?.url || clicked.prevUrl || '';
        let finalTitle = afterProbe?.title || '';
        const deadline = startedAt + 360;
        while (Date.now() < deadline) {
          const probe = await evalCdpJson<{ readyState: string; url: string; title: string }>(
            cdpBackend.cdpCommand,
            `({ readyState: document.readyState || 'complete', url: location.href || '', title: String(document.title || '').replace(/\\s+/g, ' ').trim().slice(0, 180) })`,
            targetId,
          );
          if (probe) {
            finalUrl = probe.url || finalUrl;
            finalTitle = probe.title || finalTitle;
            if (
              probe.readyState !== 'loading' &&
              (finalUrl !== clicked.prevUrl || Date.now() - startedAt >= 45)
            ) {
              break;
            }
          }
          if (Date.now() + 45 >= deadline) break;
          await sleep(45);
        }

        if (beforeProbe && finalUrl !== afterProbe?.url) {
          afterProbe = await probeInteractivePage(cdpBackend.cdpCommand, targetId);
        }

        // Release focus from clicked buttons (without touching text inputs) when no dialog
        // remains open so subsequent keyboard inputs land directly on the interactive surface.
        if (!afterProbe?.activeDialog) {
          await focusInteractiveSurface(cdpBackend.cdpCommand, targetId);
          lastFocusedKeyTargetId = targetId ?? null;
        }

        await notifyVisualMutation();

        return {
          ok: true,
          actionSeq,
          action: 'click_text',
          clickedText: redactSecretText(clicked.clickedText ?? query).slice(0, 160),
          url: redactSecretText(finalUrl).slice(0, 320),
          title: redactSecretText(finalTitle).slice(0, 180),
          elapsedMs: Date.now() - startedAt,
          ...formatGroundedProbeFields(beforeProbe, afterProbe),
        };
      }

      if (input.action === 'reload') {
        stopActiveKeyBurst();
        lastFocusedKeyTargetId = null;
        const res = await runCdpCommand(cdpBackend.cdpCommand, 'Page.reload', {}, targetId);
        await notifyVisualMutation();
        return {
          ok: res.ok,
          actionSeq,
          action: 'reload',
          elapsedMs: Date.now() - startedAt,
          ...(res.error ? { error: redactSecretText(res.error) } : {}),
        };
      }

      if (input.action === 'back' || input.action === 'forward') {
        stopActiveKeyBurst();
        lastFocusedKeyTargetId = null;
        const hist = await runCdpCommand<{
          currentIndex?: number;
          entries?: Array<{ id: number; url?: string; title?: string }>;
        }>(cdpBackend.cdpCommand, 'Page.getNavigationHistory', {}, targetId);
        if (!hist.ok || !Array.isArray(hist.result?.entries)) {
          return {
            ok: false,
            actionSeq,
            action: input.action,
            error: redactSecretText(hist.error ?? 'history_unavailable'),
            elapsedMs: Date.now() - startedAt,
          };
        }
        const curIdx = typeof hist.result.currentIndex === 'number' ? hist.result.currentIndex : 0;
        const targetEntry = hist.result.entries[curIdx + (input.action === 'back' ? -1 : 1)];
        if (!targetEntry) {
          return {
            ok: false,
            actionSeq,
            action: input.action,
            error: 'history_boundary_reached',
            elapsedMs: Date.now() - startedAt,
          };
        }
        const nav = await runCdpCommand(
          cdpBackend.cdpCommand,
          'Page.navigateToHistoryEntry',
          { entryId: targetEntry.id },
          targetId,
        );
        await notifyVisualMutation();
        return {
          ok: nav.ok,
          actionSeq,
          action: input.action,
          url: redactSecretText(targetEntry.url ?? '').slice(0, 320),
          title: redactSecretText(targetEntry.title ?? '').slice(0, 180),
          elapsedMs: Date.now() - startedAt,
          ...(nav.error ? { error: redactSecretText(nav.error) } : {}),
        };
      }

      return {
        ok: false,
        actionSeq,
        error: 'unsupported_browser_action',
        elapsedMs: Date.now() - startedAt,
      };
    },

    async probeActivePageState(): Promise<Record<string, unknown> | null> {
      if (isExplicitPrivacyTakeoverActive(deps.arbiter)) return null;
      const cdpBackend = resolveCdpBackend();
      if (!cdpBackend) return null;
      const knownActiveId = cdpBackend.getActiveTabId?.() || '';
      let targetId: string | undefined = knownActiveId || undefined;
      if (!targetId) {
        const targetsRes = await runCdpTargets(cdpBackend.cdpTargets);
        if (!targetsRes.ok) return null;
        targetId = pickActiveOrPrimaryPageTarget(targetsRes.targets, knownActiveId)?.targetId;
      }
      const probe = await probeInteractivePage(cdpBackend.cdpCommand, targetId);
      if (!probe || !probe.__hi0InteractiveProbe) return null;
      return {
        url: redactSecretText(probe.url ?? '').slice(0, 320),
        title: redactSecretText(probe.title ?? '').slice(0, 180),
        activeDialog: probe.activeDialog
          ? {
              text: redactSecretText(probe.activeDialog.text).slice(0, 200),
              buttons: (probe.activeDialog.buttons ?? [])
                .map((b) => redactSecretText(b).slice(0, 44))
                .slice(0, 6),
            }
          : null,
        visibleButtons: (probe.visibleButtons ?? [])
          .map((b) => redactSecretText(b).slice(0, 44))
          .slice(0, 14),
        ...(probe.liveStateSummary
          ? { liveStateSummary: redactSecretText(probe.liveStateSummary).slice(0, 320) }
          : {}),
      };
    },

    stopActiveKeyBurst,
    isKeyBurstActive,
    adjustActiveKeyBurstSpeed,
    getActiveKeyBurstIntervalMs,

    async desktopInput(input: GeminiLiveDesktopInput): Promise<Record<string, unknown>> {
      const startedAt = Date.now();
      const actionSeq = ++actionCounter;
      if (input.action === 'stop') {
        const stopped = stopActiveKeyBurst();
        return {
          ok: true,
          actionSeq,
          action: 'stop',
          stopped,
          elapsedMs: Date.now() - startedAt,
        };
      }
      // Any new explicit desktop input supersedes any running autonomous repeating key burst
      stopActiveKeyBurst();
      if (isExplicitPrivacyTakeoverActive(deps.arbiter)) {
        return {
          ok: false,
          code: 'HUMAN_IN_CONTROL',
          error: 'HUMAN_IN_CONTROL',
        };
      }

      const shadow = deps.getShadow?.();
      const visibleWaylandWins = shadow
        ? shadow.windows().filter((w) => !w.hidden && !w.minimized && w.width > 0 && w.height > 0)
        : [];
      const routeToHostBrowser =
        Boolean(deps.hostBrowser?.isRunning()) &&
        (deps.hostBrowser?.shouldPreferForDesktopScreenshot
          ? deps.hostBrowser.shouldPreferForDesktopScreenshot(visibleWaylandWins.length)
          : visibleWaylandWins.length === 0);

      if (routeToHostBrowser && deps.hostBrowser) {
        const hb = deps.hostBrowser;
        const hbCdpTargets = (opts?: CdpCallOptions) => hb.cdpTargets(opts);
        const hbCdpCommand = <R = unknown>(
          method: string,
          params?: Record<string, unknown>,
          tid?: string,
          opts?: CdpCallOptions,
        ) => hb.cdpCommand<R>(method, params, tid, opts);

        const knownActiveId = hb.getActiveTabId?.() || '';
        let targetId: string | undefined = knownActiveId || undefined;
        if (!targetId) {
          const targetsRes = await runCdpTargets(hbCdpTargets);
          if (!targetsRes.ok && targetsRes.timedOut) {
            return {
              ok: false,
              actionSeq,
              action: input.action,
              error: redactSecretText(targetsRes.error),
              elapsedMs: Date.now() - startedAt,
            };
          }
          const targets = targetsRes.ok ? targetsRes.targets : [];
          targetId = pickActiveOrPrimaryPageTarget(targets, knownActiveId)?.targetId;
        }
        const isFastKeyBurst =
          input.action === 'key' &&
          ((Array.isArray(input.keys) && input.keys.length > 0) ||
            (typeof input.repeat === 'number' && input.repeat > 1));
        const beforeProbe = isFastKeyBurst
          ? null
          : await probeInteractivePage(hbCdpCommand, targetId);
        void runCdpCommand(hbCdpCommand, 'Page.bringToFront', {}, targetId);

        if (input.action === 'click') {
          lastFocusedKeyTargetId = null;
          if (typeof input.x !== 'number' || typeof input.y !== 'number') {
            return {
              ok: false,
              actionSeq,
              action: 'click',
              error: 'missing_coordinates',
              elapsedMs: Date.now() - startedAt,
            };
          }
          const vw = beforeProbe?.viewportW ?? 1280;
          const vh = beforeProbe?.viewportH ?? 800;
          let x = input.x;
          let y = input.y;
          // Normalize [0..1] ratio or out-of-viewport [0..1000] normalized coordinates to CSS pixels
          if (x > 0 && x <= 1 && y > 0 && y <= 1) {
            x *= vw;
            y *= vh;
          } else if ((x > vw || y > vh) && x <= 1000 && y <= 1000) {
            x = (x / 1000) * vw;
            y = (y / 1000) * vh;
          }
          x = Math.max(0, Math.min(vw - 1, Math.round(x)));
          y = Math.max(0, Math.min(vh - 1, Math.round(y)));

          const hitInfo = beforeProbe
            ? await evalCdpJson<{ tag: string; text: string } | null>(
                deps.hostBrowser.cdpCommand,
                `(() => {
                  const el = document.elementFromPoint(${x}, ${y});
                  if (!el) return null;
                  const interactive = typeof el.closest === 'function'
                    ? (el.closest('button, a, [role="button"], input[type="submit"], input[type="button"]') || el)
                    : el;
                  const txt = String(
                    interactive.innerText ||
                    interactive.textContent ||
                    interactive.getAttribute('aria-label') ||
                    interactive.getAttribute('value') ||
                    ''
                  ).replace(/\\s+/g, ' ').trim().slice(0, 120);
                  return { tag: interactive.tagName.toLowerCase(), text: txt };
                })()`,
                targetId,
              )
            : null;
          const hitLabel = hitInfo
            ? `${hitInfo.tag}${hitInfo.text ? `:${hitInfo.text.slice(0, 60)}` : ''}`
            : null;
          const clickCommitment =
            input.confirm === true || !hitInfo?.text
              ? null
              : classifyIrreversibleControlCommitment(hitInfo.text);
          if (clickCommitment) {
            return {
              ok: false,
              actionSeq,
              action: 'click',
              x,
              y,
              error: 'confirmation_required',
              confirmationRequired: true,
              commitmentKind: clickCommitment.kind,
              targetControl: redactSecretText(hitInfo!.text).slice(0, 140),
              consequence: clickCommitment.consequence,
              elapsedMs: Date.now() - startedAt,
            };
          }

          emitPointer({
            summary: isZhUi()
              ? hitInfo?.text
                ? `点击「${redactSecretText(hitInfo.text).slice(0, 22)}」`
                : '点击页面'
              : hitInfo?.text
                ? `Clicking "${redactSecretText(hitInfo.text).slice(0, 22)}"`
                : 'Clicking page',
            tool: 'ui_pointer',
            windowKey: 'host-browser',
            kind: 'click',
            x,
            y,
            to: { x, y },
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            ...(targetId ? { targetId } : {}),
            durationMs: 1200,
          });
          const clickRes = await dispatchCdpBatch(
            deps.hostBrowser,
            [
              { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y } },
              {
                method: 'Input.dispatchMouseEvent',
                params: { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
              },
              {
                method: 'Input.dispatchMouseEvent',
                params: { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
              },
            ],
            targetId,
          );
          if (!clickRes.ok && isCdpTimeoutError(clickRes.error)) {
            return {
              ok: false,
              actionSeq,
              action: 'click',
              x,
              y,
              error: redactSecretText(clickRes.error ?? 'cdp_timeout'),
              elapsedMs: Date.now() - startedAt,
            };
          }

          if (beforeProbe && settleDelayMs > 0) {
            await sleep(settleDelayMs);
          }
          const afterProbe = beforeProbe
            ? await probeInteractivePage(hbCdpCommand, targetId)
            : null;
          await notifyVisualMutation();

          return {
            ok: clickRes.ok,
            actionSeq,
            action: 'click',
            x,
            y,
            ...(hitLabel ? { clickedElement: redactSecretText(hitLabel).slice(0, 80) } : {}),
            ...(clickRes.error ? { error: redactSecretText(clickRes.error) } : {}),
            elapsedMs: Date.now() - startedAt,
            ...formatGroundedProbeFields(beforeProbe, afterProbe),
          };
        }

        if (input.action === 'type') {
          if (!input.text) {
            return {
              ok: false,
              actionSeq,
              action: 'type',
              error: 'missing_text',
              elapsedMs: Date.now() - startedAt,
            };
          }
          const secretField = await evalCdpJson<{
            protected?: boolean;
            kind?: 'password' | 'payment_card';
          }>(deps.hostBrowser.cdpCommand, buildDetectDomSecretFieldExpr(), targetId);
          if (secretField?.protected) {
            return {
              ok: false,
              actionSeq,
              action: 'type',
              error: 'secret_field_protected',
              fieldKind: secretField.kind ?? 'password',
              message:
                'Password and payment card fields cannot be filled by AI. Ask the user to type their credentials directly.',
              elapsedMs: Date.now() - startedAt,
            };
          }
          const activeRect = await evalCdpJson<{ cx: number; cy: number; w: number; h: number } | null>(
            deps.hostBrowser.cdpCommand,
            `(() => {
              let el = document.activeElement;
              for (let d = 0; d < 8 && el && el.shadowRoot && el.shadowRoot.activeElement; d += 1) {
                el = el.shadowRoot.activeElement;
              }
              if (!el || typeof el.getBoundingClientRect !== 'function') return null;
              const r = el.getBoundingClientRect();
              if (r.width < 2 || r.height < 2) return null;
              return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
            })()`,
            targetId,
          ).catch(() => null);
          if (activeRect) {
            emitPointer({
              summary: isZhUi() ? '输入文本' : 'Typing text',
              tool: 'ui_type',
              windowKey: 'host-browser',
              kind: 'type',
              x: Math.max(0, Math.round(activeRect.cx - activeRect.w / 2)),
              y: Math.max(0, Math.round(activeRect.cy - activeRect.h / 2)),
              width: activeRect.w,
              height: activeRect.h,
              to: { x: activeRect.cx, y: activeRect.cy },
              ...(input.sessionId ? { sessionId: input.sessionId } : {}),
              ...(targetId ? { targetId } : {}),
              durationMs: 1100,
            });
          }
          const ins = await runCdpCommand(
            hbCdpCommand,
            'Input.insertText',
            { text: input.text },
            targetId,
          );
          if (beforeProbe && settleDelayMs > 0) {
            await sleep(settleDelayMs);
          }
          const afterProbe = beforeProbe
            ? await probeInteractivePage(hbCdpCommand, targetId)
            : null;
          await notifyVisualMutation();
          return {
            ok: ins.ok,
            actionSeq,
            action: 'type',
            ...(ins.error ? { error: redactSecretText(ins.error) } : {}),
            elapsedMs: Date.now() - startedAt,
            ...formatGroundedProbeFields(beforeProbe, afterProbe),
          };
        }

        if (input.action === 'key') {
          const keySeq = (
            input.keys && input.keys.length > 0
              ? input.keys
              : input.key
                ? [input.key]
                : []
          )
            .map((k) => k.trim())
            .filter(Boolean)
            .slice(0, 32);
          if (keySeq.length === 0) {
            return {
              ok: false,
              actionSeq,
              action: 'key',
              error: 'missing_key',
              elapsedMs: Date.now() - startedAt,
            };
          }

          // Intercept OS window/tab close chords (`Alt+F4`, `Ctrl+W`, `Meta+W`, `Cmd+W`) on
          // headless Host Browser so closing via shortcut closes the real tab/window cleanly.
          if (
            keySeq.length === 1 &&
            /^(alt\+f4|(?:ctrl|control|meta|cmd|command)\+w)$/i.test(keySeq[0]!)
          ) {
            lastFocusedKeyTargetId = null;
            const activeId = targetId || deps.hostBrowser.getActiveTabId?.() || '';
            if (activeId && typeof deps.hostBrowser.closeTab === 'function') {
              await deps.hostBrowser.closeTab(activeId).catch(() => null);
            } else if (typeof deps.hostBrowser.closeAll === 'function') {
              await deps.hostBrowser.closeAll().catch(() => null);
            }
            void notifyVisualMutation();
            return {
              ok: true,
              actionSeq,
              action: 'key',
              key: keySeq[0],
              closed: true,
              elapsedMs: Date.now() - startedAt,
            };
          }

          const repeatCount =
            typeof input.repeat === 'number' && Number.isFinite(input.repeat)
              ? Math.max(1, Math.min(80, Math.round(input.repeat)))
              : 1;
          const intervalMs =
            typeof input.intervalMs === 'number' && Number.isFinite(input.intervalMs)
              ? Math.max(15, Math.min(800, Math.round(input.intervalMs)))
              : 45;

          const buildCdpCommandsForKey = (rawKey: string): CdpBatchCommand[] => {
            const info = parseCdpKeyCombo(rawKey);
            const modField = info.modifiers > 0 ? { modifiers: info.modifiers } : {};
            const editCommands = resolveCdpEditCommands(info.key, info.modifiers);
            const printableText =
              info.modifiers === 0
                ? info.key === 'Enter' || info.key === '\r'
                  ? '\r'
                  : info.key === ' ' || info.key === 'Space'
                    ? ' '
                    : info.key.length === 1
                      ? info.key
                      : undefined
                : undefined;
            const keyField = info.key === 'Space' ? ' ' : info.key;
            return [
              {
                method: 'Input.dispatchKeyEvent',
                params: {
                  type: printableText ? 'rawKeyDown' : 'keyDown',
                  key: keyField,
                  ...(info.code ? { code: info.code } : {}),
                  ...(info.keyCode
                    ? { windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode }
                    : {}),
                  ...modField,
                  ...(editCommands ? { commands: editCommands } : {}),
                },
              },
              ...(printableText
                ? [
                    {
                      method: 'Input.dispatchKeyEvent',
                      params: { type: 'char', text: printableText, key: keyField },
                    },
                  ]
                : []),
              {
                method: 'Input.dispatchKeyEvent',
                params: {
                  type: 'keyUp',
                  key: keyField,
                  ...(info.code ? { code: info.code } : {}),
                  ...(info.keyCode
                    ? { windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode }
                    : {}),
                  ...modField,
                },
              },
            ];
          };

          // Ensure document/game surface holds keyboard focus lazily once per targetId
          // (reset after clicks/navigations so Play Again / Start New Game buttons never trap
          // keyboard focus) while keeping rapid follow-up key calls <20ms with zero CDP eval hop.
          const targetFocusKey = targetId ?? '__active__';
          if (lastFocusedKeyTargetId !== targetFocusKey) {
            lastFocusedKeyTargetId = targetFocusKey;
            await focusInteractiveSurface(deps.hostBrowser.cdpCommand, targetId);
          }

          const totalKeys = Math.min(400, keySeq.length * repeatCount);
          const isContinuousBurst = repeatCount > 1 || totalKeys > 6;

          if (isContinuousBurst) {
            // Non-blocking autonomous burst so full-duplex voice stays 100% responsive to
            // real-time speed changes ("go faster" / "even faster") or instant "stop" / "close".
            let cancelled = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            let currentIntervalMs = intervalMs;
            let burstDeadline = Date.now() + 25_000;
            let stepIdx = 0;
            let lastVisionAt = Date.now();
            const burstTargetId = targetId;
            const cancelThis = () => {
              cancelled = true;
              if (timer) {
                clearTimeout(timer);
                timer = null;
              }
            };
            const runNextStep = () => {
              const liveActiveId = deps.hostBrowser?.getActiveTabId?.() ?? null;
              const tabSwitchedAway = Boolean(
                burstTargetId && liveActiveId && liveActiveId !== burstTargetId,
              );
              if (
                cancelled ||
                stepIdx >= totalKeys ||
                Date.now() >= burstDeadline ||
                tabSwitchedAway ||
                isExplicitPrivacyTakeoverActive(deps.arbiter) ||
                !deps.hostBrowser?.isRunning()
              ) {
                if (activeKeyBurstControl === ctrl) {
                  activeKeyBurstControl = null;
                }
                void notifyVisualMutation();
                return;
              }
              const k = keySeq[stepIdx % keySeq.length]!;
              stepIdx += 1;
              void dispatchCdpBatch(deps.hostBrowser, buildCdpCommandsForKey(k), burstTargetId)
                .then(() => {
                  if (cancelled) return;
                  const now = Date.now();
                  if (now - lastVisionAt >= 650) {
                    lastVisionAt = now;
                    void notifyVisualMutation();
                  }
                  timer = setTimeout(runNextStep, currentIntervalMs);
                })
                .catch(() => {
                  if (activeKeyBurstControl === ctrl) {
                    activeKeyBurstControl = null;
                  }
                });
            };
            const ctrl = {
              cancel: cancelThis,
              adjustSpeed: (mode: 'faster' | 'max' | 'slower') => {
                if (mode === 'max') {
                  currentIntervalMs = 15;
                } else if (mode === 'faster') {
                  currentIntervalMs = Math.max(15, Math.round(currentIntervalMs * 0.5));
                } else {
                  currentIntervalMs = Math.min(600, Math.round(currentIntervalMs * 1.8));
                }
                burstDeadline = Math.max(burstDeadline, Date.now() + 12_000);
                // If a slow timer is currently sleeping, reschedule immediately so speed-up feels instant!
                if (!cancelled && timer && mode !== 'slower') {
                  clearTimeout(timer);
                  timer = setTimeout(runNextStep, currentIntervalMs);
                }
                return currentIntervalMs;
              },
              getIntervalMs: () => currentIntervalMs,
            };
            activeKeyBurstControl = ctrl;
            runNextStep();
            return {
              ok: true,
              actionSeq,
              action: 'key',
              mode: 'continuous_burst',
              keys: keySeq,
              intervalMs: currentIntervalMs,
              repeat: repeatCount,
              totalScheduled: totalKeys,
              elapsedMs: Date.now() - startedAt,
            };
          }

          // Synchronous fast single key or short burst (e.g. ["ArrowLeft", "ArrowDown"])
          let lastRes: { ok: boolean; error?: string } = { ok: true };
          for (let i = 0; i < keySeq.length; i += 1) {
            if (i > 0) {
              await sleep(intervalMs);
            }
            lastRes = await dispatchCdpBatch(
              deps.hostBrowser,
              buildCdpCommandsForKey(keySeq[i]!),
              targetId,
            );
            if (!lastRes.ok && isCdpTimeoutError(lastRes.error)) {
              return {
                ok: false,
                actionSeq,
                action: 'key',
                key: keySeq[i],
                keys: keySeq,
                error: redactSecretText(lastRes.error ?? 'cdp_timeout'),
                elapsedMs: Date.now() - startedAt,
              };
            }
          }

          if (keySeq.length === 1 && beforeProbe && settleDelayMs > 0) {
            await sleep(settleDelayMs);
          }
          const afterProbe =
            keySeq.length === 1 && beforeProbe
              ? await probeInteractivePage(hbCdpCommand, targetId)
              : null;
          // Push fresh vision frame asynchronously so fast voice commands return in <40ms
          void notifyVisualMutation();

          return {
            ok: lastRes.ok,
            actionSeq,
            action: 'key',
            key: keySeq[0],
            ...(keySeq.length > 1 ? { keys: keySeq } : {}),
            ...(lastRes.error ? { error: redactSecretText(lastRes.error) } : {}),
            elapsedMs: Date.now() - startedAt,
            ...(keySeq.length === 1 ? formatGroundedProbeFields(beforeProbe, afterProbe) : {}),
          };
        }
      }

      if (!shadow) {
        return {
          ok: false,
          actionSeq,
          action: input.action,
          error: 'shadow_compositor_unavailable',
          elapsedMs: Date.now() - startedAt,
        };
      }

      const beforeHash = await captureShadowHash(shadow);
      const focusedShadowWin =
        typeof shadow.windows === 'function'
          ? shadow.windows().find((w) => w.focused && !w.minimized && !w.hidden) ??
            shadow.windows().find((w) => !w.minimized && !w.hidden)
          : undefined;

      if (input.action === 'key') {
        const keySeq = (
          input.keys && input.keys.length > 0
            ? input.keys
            : input.key
              ? [input.key]
              : []
        )
          .map((k) => k.trim())
          .filter(Boolean)
          .slice(0, 32);
        if (keySeq.length === 0) {
          return {
            ok: false,
            actionSeq,
            action: 'key',
            error: 'missing_key',
            elapsedMs: Date.now() - startedAt,
          };
        }
        const repeatCount =
          typeof input.repeat === 'number' && Number.isFinite(input.repeat)
            ? Math.max(1, Math.min(80, Math.round(input.repeat)))
            : 1;
        const intervalMs =
          typeof input.intervalMs === 'number' && Number.isFinite(input.intervalMs)
            ? Math.max(15, Math.min(800, Math.round(input.intervalMs)))
            : 45;
        const totalKeys = Math.min(400, keySeq.length * repeatCount);
        for (let step = 0; step < totalKeys; step += 1) {
          if (step > 0) await sleep(intervalMs);
          if (isExplicitPrivacyTakeoverActive(deps.arbiter)) break;
          await shadow.pointerAction({ action: 'key', key: keySeq[step % keySeq.length]! });
        }
        if (totalKeys === 1 && beforeHash && settleDelayMs > 0) {
          await sleep(settleDelayMs);
        }
        const afterHash = totalKeys === 1 && beforeHash ? await captureShadowHash(shadow) : null;
        const uiChanged = beforeHash && afterHash ? beforeHash !== afterHash : undefined;
        void notifyVisualMutation();
        return {
          ok: true,
          actionSeq,
          action: 'key',
          key: keySeq[0],
          ...(keySeq.length > 1 ? { keys: keySeq } : {}),
          ...(repeatCount > 1 ? { repeat: repeatCount } : {}),
          ...(uiChanged !== undefined ? { uiChanged } : {}),
          ...(uiChanged === false ? { warning: NO_UI_CHANGE_WARNING } : {}),
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (input.action === 'click') {
        if (typeof input.x !== 'number' || typeof input.y !== 'number') {
          return {
            ok: false,
            actionSeq,
            action: 'click',
            error: 'missing_coordinates',
            elapsedMs: Date.now() - startedAt,
          };
        }
        const vw = 1280;
        const vh = 800;
        let rx = input.x;
        let ry = input.y;
        if (rx > 0 && rx <= 1 && ry > 0 && ry <= 1) {
          rx *= vw;
          ry *= vh;
        } else if ((rx > vw || ry > vh) && rx <= 1000 && ry <= 1000) {
          rx = (rx / 1000) * vw;
          ry = (ry / 1000) * vh;
        }
        const x = Math.max(0, Math.min(vw - 1, Math.round(rx)));
        const y = Math.max(0, Math.min(vh - 1, Math.round(ry)));
        emitPointer({
          summary: isZhUi() ? '点击桌面应用' : 'Clicking app',
          tool: 'ui_pointer',
          windowKey: focusedShadowWin?.key ?? 'stage',
          kind: 'click',
          x,
          y,
          to: { x, y },
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          durationMs: 1200,
        });
        await shadow.pointerAction({ action: 'click', x, y });
        if (beforeHash && settleDelayMs > 0) {
          await sleep(settleDelayMs);
        }
        const afterHash = beforeHash ? await captureShadowHash(shadow) : null;
        const uiChanged = beforeHash && afterHash ? beforeHash !== afterHash : undefined;
        await notifyVisualMutation();
        return {
          ok: true,
          actionSeq,
          action: 'click',
          x,
          y,
          ...(uiChanged !== undefined ? { uiChanged } : {}),
          ...(uiChanged === false ? { warning: NO_UI_CHANGE_WARNING } : {}),
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (input.action === 'type') {
        if (typeof input.text !== 'string' || input.text.length === 0) {
          return {
            ok: false,
            actionSeq,
            action: 'type',
            error: 'missing_text',
            elapsedMs: Date.now() - startedAt,
          };
        }
        if (focusedShadowWin) {
          const cx = Math.round(focusedShadowWin.x + focusedShadowWin.width * 0.5);
          const cy = Math.round(focusedShadowWin.y + focusedShadowWin.height * 0.5);
          emitPointer({
            summary: isZhUi() ? '输入文本' : 'Typing text',
            tool: 'ui_type',
            windowKey: focusedShadowWin.key,
            kind: 'type',
            x: cx,
            y: cy,
            to: { x: cx, y: cy },
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            durationMs: 1100,
          });
        }
        await shadow.typeText(input.text);
        if (beforeHash && settleDelayMs > 0) {
          await sleep(settleDelayMs);
        }
        const afterHash = beforeHash ? await captureShadowHash(shadow) : null;
        const uiChanged = beforeHash && afterHash ? beforeHash !== afterHash : undefined;
        await notifyVisualMutation();
        return {
          ok: true,
          actionSeq,
          action: 'type',
          ...(uiChanged !== undefined ? { uiChanged } : {}),
          ...(uiChanged === false ? { warning: NO_UI_CHANGE_WARNING } : {}),
          elapsedMs: Date.now() - startedAt,
        };
      }

      return {
        ok: false,
        actionSeq,
        error: 'unsupported_desktop_input_action',
        elapsedMs: Date.now() - startedAt,
      };
    },
  };
}
