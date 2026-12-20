import { createHash } from 'node:crypto';
import type {
  GeminiLiveBrowserActionInput,
  GeminiLiveDesktopInput,
  GeminiLiveOpenUrlOrAppInput,
} from '@hi0/managed-agent';
import type { McpToolName } from '@hi0/protocol';
import { isExplicitPrivacyTakeoverActive, type ArbiterSnapshot } from './arbiter.js';
import { redactSecretText } from './redaction.js';
import type { ShadowCompositor } from './shadow-compositor.js';
import type { CdpCommandResult, CdpTarget, LaunchAppResult } from './vm-driver.js';

export interface LiveReflexVmLike {
  launchApp(app: string, args?: string[]): Promise<LaunchAppResult>;
  cdpTargets?(cdpPort?: number): Promise<CdpTarget[]>;
  cdpCommand?<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    cdpPort?: number,
  ): Promise<CdpCommandResult<T>>;
}

export interface LiveReflexHostBrowserLike {
  isEnabled(): boolean;
  isRunning(): boolean;
  shouldPreferForDesktopScreenshot?(visibleWaylandWindowCount: number): boolean;
  markWaylandActive?(): void;
  launchApp(app: string, args?: string[]): Promise<LaunchAppResult | null>;
  cdpTargets(): Promise<CdpTarget[]>;
  cdpCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
  ): Promise<CdpCommandResult<T>>;
}

export interface LiveReflexActuatorDeps {
  arbiter?: {
    getSnapshot?: () => Pick<ArbiterSnapshot, 'state' | 'locked'>;
    guardMcpTool?: (tool: McpToolName) => unknown;
  };
  vm?: LiveReflexVmLike;
  hostBrowser?: LiveReflexHostBrowserLike | null;
  getShadow?: () => ShadowCompositor | undefined;
  onAfterVisualMutation?: () => void | Promise<void>;
  /** Milliseconds to let UI/modal/game-tile animations settle before post-action ground-truth diff (default 95ms). */
  postActionSettleMs?: number;
}

export interface LiveReflexActuators {
  openUrlOrApp(input: GeminiLiveOpenUrlOrAppInput): Promise<Record<string, unknown>>;
  browserAction(input: GeminiLiveBrowserActionInput): Promise<Record<string, unknown>>;
  desktopInput(input: GeminiLiveDesktopInput): Promise<Record<string, unknown>>;
}

interface RawDomPageSummary {
  readyState?: string;
  url?: string;
  title?: string;
  headings?: string[];
  topItems?: string[];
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
  liveStateSummary?: string;
  stateSig?: string;
}

const FORBIDDEN_URL_SCHEME_RE =
  /^(?:javascript|data|vbscript|blob|chrome|chrome-extension|devtools|view-source):/i;

const NO_UI_CHANGE_WARNING =
  'NO_UI_CHANGE: The screen and page state did NOT change after this action (possibly blocked by a confirmation dialog, unfocused canvas, invalid move direction, or missed target). Do NOT claim the action succeeded — check activeDialog / visibleButtons / liveStateSummary and respond honestly.';

const READ_PAGE_SUMMARY_EXPR = `(() => {
  const clean = (s, max = 160) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = window.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none';
  };
  const readyState = document.readyState || 'loading';
  const url = location.href || '';
  const title = clean(document.title, 180);
  const seen = new Set();
  const headings = [];
  for (const el of document.querySelectorAll('h1, h2, h3, [role="heading"]')) {
    if (headings.length >= 10) break;
    if (!isVisible(el)) continue;
    const t = clean(el.innerText || el.textContent, 140);
    if (t.length >= 2 && !seen.has(t)) {
      seen.add(t);
      headings.push(t);
    }
  }
  const topItems = [];
  const collectItems = (selector) => {
    for (const el of document.querySelectorAll(selector)) {
      if (topItems.length >= 12) break;
      if (!isVisible(el)) continue;
      const t = clean(el.innerText || el.textContent, 150);
      if (t.length >= 8 && !seen.has(t)) {
        seen.add(t);
        topItems.push(t);
      }
    }
  };
  collectItems('.titleline > a, article h2, article h3, main h2, main h3, [data-testid*="headline"]');
  if (topItems.length < 3) {
    collectItems('main a, article a, table a');
  }
  let textPreview = '';
  if (headings.length === 0 && topItems.length === 0 && document.body) {
    textPreview = clean(document.body.innerText || document.body.textContent, 600);
  }
  return { readyState, url, title, headings, topItems, textPreview };
})()`;

/**
 * Fast (< 5ms) post-action ground-truth probe across DOM apps, confirmation modals,
 * localStorage game/app boards (such as play2048.co / 2048), and <canvas> pixels.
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
  const extractButtonsIn = (root, cap = 10) => {
    const out = [];
    const seen = new Set();
    const els = root.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a, div, span');
    for (const el of els) {
      if (out.length >= cap) break;
      if (!isVisible(el)) continue;
      const tag = el.tagName;
      if (tag === 'DIV' || tag === 'SPAN') {
        if (el.children.length > 2) continue;
        if (window.getComputedStyle(el).cursor !== 'pointer') continue;
      }
      const label = clean(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('value'), 44);
      if (label.length >= 2 && label.length <= 40 && !seen.has(label)) {
        seen.add(label);
        out.push(label);
      }
    }
    return out;
  };

  let activeDialog = null;
  const dialogCandidates = Array.from(
    document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'),
  );
  for (const el of document.querySelectorAll('div, section')) {
    if (dialogCandidates.length >= 8) break;
    if (!isVisible(el)) continue;
    const st = window.getComputedStyle(el);
    if ((st.position === 'fixed' || st.position === 'absolute') && parseInt(st.zIndex || '0', 10) >= 10) {
      const r = el.getBoundingClientRect();
      if (r.width >= 180 && r.width <= window.innerWidth * 0.94 && r.height >= 80 && r.height <= window.innerHeight * 0.9) {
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

  const visibleButtons = extractButtonsIn(document, 10);

  // Extract compact live game/board/score state when present (DOM or same-origin localStorage)
  const stateParts = [];
  let rawStorageFinger = '';
  try {
    const ls = window.localStorage;
    if (ls) {
      for (let i = 0; i < Math.min(ls.length, 24); i++) {
        const k = ls.key(i) || '';
        if (!/game|board|grid|2048|score|state/i.test(k)) continue;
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
    liveStateSummary: stateParts.join(' | ').slice(0, 320),
    stateSig: fnv1a(sigInput),
  };
})()`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

export function normalizeReflexUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (FORBIDDEN_URL_SCHEME_RE.test(trimmed)) return null;
  if (trimmed === 'about:blank') return 'about:blank';

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'file:' && parsed.pathname.startsWith('/workspace/')) {
        return parsed.toString();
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
    if (!parsed.hostname) {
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
  browser: 'chromium',
  chrome: 'chromium',
  'google-chrome': 'chromium',
  files: 'thunar',
  'file-manager': 'thunar',
};

export function resolveReflexAppId(rawApp: string): string {
  const clean = rawApp.trim().toLowerCase();
  return SPOKEN_APP_ALIASES[clean] ?? clean;
}

function sanitizeCompactPageSummary(raw: RawDomPageSummary | null | undefined): {
  url: string;
  title: string;
  headings: string[];
  topItems: string[];
  textPreview?: string;
} {
  const maxChars = 2_400;
  let usedChars = 0;
  const takeClean = (val: unknown, itemCap = 160): string | null => {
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
      if (headings.length >= 10) break;
    }
  }
  const topItems: string[] = [];
  if (Array.isArray(raw?.topItems)) {
    for (const item of raw.topItems) {
      const c = takeClean(item, 150);
      if (c) topItems.push(c);
      if (topItems.length >= 12) break;
    }
  }
  const textPreview =
    headings.length === 0 && topItems.length === 0
      ? (takeClean(raw?.textPreview, 520) ?? undefined)
      : undefined;

  return {
    url,
    title,
    headings,
    topItems,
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
  const uiChanged = before && before.__hi0InteractiveProbe ? before.stateSig !== after.stateSig : true;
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
    .slice(0, 10);
  const liveStateSummary = after.liveStateSummary
    ? redactSecretText(after.liveStateSummary).slice(0, 320)
    : undefined;

  return {
    uiChanged,
    ...(activeDialog ? { activeDialog } : {}),
    ...(visibleButtons.length > 0 ? { visibleButtons } : {}),
    ...(liveStateSummary ? { liveStateSummary } : {}),
    ...(!uiChanged ? { warning: NO_UI_CHANGE_WARNING } : {}),
  };
}

function pickPrimaryPageTarget(targets: readonly CdpTarget[]): CdpTarget | undefined {
  const pages = targets.filter(
    (t) =>
      t.type === 'page' &&
      !t.url.startsWith('devtools://') &&
      !t.url.startsWith('chrome-extension://'),
  );
  return pages[0];
}

const CDP_KEY_MAP: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
};

export function createLiveReflexActuators(deps: LiveReflexActuatorDeps): LiveReflexActuators {
  let actionCounter = 0;
  const settleDelayMs = Math.max(0, deps.postActionSettleMs ?? 95);

  const notifyVisualMutation = async (): Promise<void> => {
    if (isExplicitPrivacyTakeoverActive(deps.arbiter)) return;
    try {
      await deps.onAfterVisualMutation?.();
    } catch {
      // Non-fatal
    }
  };

  const resolveCdpBackend = (): {
    kind: 'host-browser' | 'vm';
    cdpTargets: () => Promise<CdpTarget[]>;
    cdpCommand: <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
    ) => Promise<CdpCommandResult<T>>;
  } | null => {
    if (deps.hostBrowser?.isEnabled()) {
      const hb = deps.hostBrowser;
      return {
        kind: 'host-browser',
        cdpTargets: () => hb.cdpTargets().catch(() => []),
        cdpCommand: <T = unknown>(
          method: string,
          params?: Record<string, unknown>,
          targetId?: string,
        ) => hb.cdpCommand<T>(method, params, targetId),
      };
    }
    if (deps.vm?.cdpCommand) {
      const vm = deps.vm;
      return {
        kind: 'vm',
        cdpTargets: () => (vm.cdpTargets ? vm.cdpTargets().catch(() => []) : Promise.resolve([])),
        cdpCommand: <T = unknown>(
          method: string,
          params?: Record<string, unknown>,
          targetId?: string,
        ) => vm.cdpCommand!<T>(method, params, targetId),
      };
    }
    return null;
  };

  const evalCdpJson = async <T = unknown>(
    cdpCommand: <R = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
    ) => Promise<CdpCommandResult<R>>,
    expression: string,
    targetId?: string,
  ): Promise<T | null> => {
    try {
      const res = await cdpCommand<{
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
      );
      if (!res.ok || res.result?.exceptionDetails) {
        return null;
      }
      return (res.result?.result?.value as T | undefined) ?? null;
    } catch {
      return null;
    }
  };

  const probeInteractivePage = async (
    cdpCommand: <R = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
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

      if (input.url && input.url.trim()) {
        const normalizedUrl = normalizeReflexUrl(input.url);
        if (!normalizedUrl) {
          return {
            ok: false,
            actionSeq,
            error: 'invalid_or_disallowed_url',
            elapsedMs: Date.now() - startedAt,
          };
        }

        const cdpBackend = resolveCdpBackend();
        let targetId: string | undefined;
        let previousUrl: string | undefined;
        let usedFastPath = false;

        if (cdpBackend) {
          const existingTargets = await cdpBackend.cdpTargets();
          const primary = pickPrimaryPageTarget(existingTargets);
          if (primary) {
            usedFastPath = true;
            targetId = primary.targetId;
            previousUrl = primary.url;
            void cdpBackend.cdpCommand('Page.bringToFront', {}, targetId).catch(() => undefined);
            const navOutcome = await Promise.race([
              cdpBackend
                .cdpCommand<{ errorText?: string }>(
                  'Page.navigate',
                  { url: normalizedUrl },
                  targetId,
                )
                .then((res) => ({ kind: 'done' as const, res })),
              sleep(650).then(() => ({ kind: 'timeout' as const })),
            ]);
            if (navOutcome.kind === 'done') {
              if (!navOutcome.res.ok) {
                return {
                  ok: false,
                  actionSeq,
                  error: redactSecretText(navOutcome.res.error ?? 'navigation_failed'),
                  elapsedMs: Date.now() - startedAt,
                };
              }
              if (navOutcome.res.result?.errorText) {
                return {
                  ok: false,
                  actionSeq,
                  error: redactSecretText(navOutcome.res.result.errorText),
                  elapsedMs: Date.now() - startedAt,
                };
              }
            }
            if (cdpBackend.kind === 'vm') {
              void focusAndMaximizeWaylandChromium();
            }
          }
        }

        if (!usedFastPath) {
          if (deps.hostBrowser?.isEnabled()) {
            const launched = await deps.hostBrowser.launchApp('chromium', [normalizedUrl]);
            if (launched && !launched.ok) {
              return {
                ok: false,
                actionSeq,
                error: redactSecretText(launched.error ?? 'browser_launch_failed'),
                elapsedMs: Date.now() - startedAt,
              };
            }
            if (launched?.targetId) {
              targetId = launched.targetId;
            }
          } else if (deps.vm) {
            deps.hostBrowser?.markWaylandActive?.();
            const launched = await deps.vm.launchApp('chromium', [normalizedUrl]);
            if (!launched.ok) {
              return {
                ok: false,
                actionSeq,
                error: redactSecretText(launched.error ?? 'browser_launch_failed'),
                elapsedMs: Date.now() - startedAt,
              };
            }
            if (launched.targetId) {
              targetId = launched.targetId;
            }
            void focusAndMaximizeWaylandChromium();
          } else {
            return {
              ok: false,
              actionSeq,
              error: 'browser_runtime_unavailable',
              elapsedMs: Date.now() - startedAt,
            };
          }
        }

        // Brief non-blocking readiness & DOM headline poll (`<= 900ms` total budget, never hanging!)
        let rawSummary: RawDomPageSummary | null = null;
        const activeCdp = resolveCdpBackend();
        if (activeCdp) {
          const pollDeadline = startedAt + 860;
          while (Date.now() < pollDeadline) {
            if (!targetId) {
              const latestTargets = await activeCdp.cdpTargets();
              targetId = pickPrimaryPageTarget(latestTargets)?.targetId;
            }
            if (targetId || activeCdp.kind === 'host-browser') {
              const candidate = await evalCdpJson<RawDomPageSummary>(
                activeCdp.cdpCommand,
                READ_PAGE_SUMMARY_EXPR,
                targetId,
              );
              if (candidate) {
                rawSummary = candidate;
                const stillOldUrl = Boolean(
                  previousUrl &&
                    previousUrl !== normalizedUrl &&
                    candidate.url &&
                    candidate.url === previousUrl,
                );
                const hasContent =
                  Boolean(candidate.title && candidate.title.trim()) ||
                  (candidate.topItems?.length ?? 0) > 0 ||
                  (candidate.headings?.length ?? 0) > 0;
                if (!stillOldUrl && candidate.readyState !== 'loading' && hasContent) {
                  break;
                }
              }
            }
            if (Date.now() + 45 >= pollDeadline) break;
            await sleep(45);
          }
        }

        await notifyVisualMutation();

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
          ok: true,
          actionSeq,
          mode: usedFastPath ? 'fast_navigate' : 'cold_launch',
          elapsedMs: Date.now() - startedAt,
          url: clean.url || normalizedUrl,
          pageTitle: clean.title,
          topHeadlinesOrTextPreview,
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

      const targets = await cdpBackend.cdpTargets();
      const targetId = pickPrimaryPageTarget(targets)?.targetId;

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
        const scrollExpr = `(() => {
          const prevScrollY = Math.round(window.scrollY || 0);
          window.scrollBy({ top: ${delta}, behavior: 'instant' });
          const scrollY = Math.round(window.scrollY || 0);
          return {
            url: location.href || '',
            title: String(document.title || '').replace(/\\s+/g, ' ').trim().slice(0, 160),
            prevScrollY,
            scrollY,
            maxScrollY: Math.max(0, Math.round((document.documentElement?.scrollHeight || 0) - window.innerHeight)),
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
        void cdpBackend.cdpCommand('Page.bringToFront', {}, targetId).catch(() => undefined);

        const clickExpr = `((needleRaw) => {
          const needle = String(needleRaw || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (!needle) return { found: false };
          const isVisible = (el) => {
            if (!el || typeof el.getBoundingClientRect !== 'function') return false;
            const r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) return false;
            const st = window.getComputedStyle(el);
            return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || '1') > 0.04;
          };
          const primarySelector = 'a, button, [role="button"], [role="link"], input[type="submit"], input[type="button"], summary';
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
            const label = String(rawLabel).replace(/\\s+/g, ' ').trim();
            if (!label || label.length > 140) continue;
            const lower = label.toLowerCase();
            let rank = 99;
            if (lower === needle) rank = 0;
            else if (lower.startsWith(needle)) rank = 2;
            else if (lower.includes(needle)) rank = 4;
            if (rank >= 99) continue;
            const inDialog = Boolean(el.closest('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]'));
            const score = rank - (inDialog ? 1 : 0);
            if (score < bestScore) {
              best = el;
              bestScore = score;
              bestLabel = label;
              if (score <= -1) break;
            }
          }
          if (!best) return { found: false };
          const prevUrl = location.href || '';
          best.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          const rect = best.getBoundingClientRect();
          const cx = Math.round(rect.left + rect.width / 2);
          const cy = Math.round(rect.top + rect.height / 2);
          best.click();
          return {
            found: true,
            clickedText: bestLabel.slice(0, 160),
            prevUrl,
            cx,
            cy,
          };
        })(${JSON.stringify(query)})`;

        const clicked = await evalCdpJson<{
          found: boolean;
          clickedText?: string;
          prevUrl?: string;
          cx?: number;
          cy?: number;
        }>(cdpBackend.cdpCommand, clickExpr, targetId);

        if (!clicked?.found) {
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
          await cdpBackend
            .cdpCommand(
              'Input.dispatchMouseEvent',
              { type: 'mouseMoved', x: clicked.cx, y: clicked.cy },
              targetId,
            )
            .catch(() => null);
          await cdpBackend
            .cdpCommand(
              'Input.dispatchMouseEvent',
              { type: 'mousePressed', x: clicked.cx, y: clicked.cy, button: 'left', clickCount: 1 },
              targetId,
            )
            .catch(() => null);
          await cdpBackend
            .cdpCommand(
              'Input.dispatchMouseEvent',
              { type: 'mouseReleased', x: clicked.cx, y: clicked.cy, button: 'left', clickCount: 1 },
              targetId,
            )
            .catch(() => null);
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
        const res = await cdpBackend.cdpCommand('Page.reload', {}, targetId);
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
        const hist = await cdpBackend.cdpCommand<{
          currentIndex?: number;
          entries?: Array<{ id: number; url?: string; title?: string }>;
        }>('Page.getNavigationHistory', {}, targetId);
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
        const nav = await cdpBackend.cdpCommand(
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

    async desktopInput(input: GeminiLiveDesktopInput): Promise<Record<string, unknown>> {
      const startedAt = Date.now();
      const actionSeq = ++actionCounter;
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
        const targets = await deps.hostBrowser.cdpTargets().catch(() => []);
        const targetId = pickPrimaryPageTarget(targets)?.targetId;
        const beforeProbe = await probeInteractivePage(deps.hostBrowser.cdpCommand, targetId);
        void deps.hostBrowser.cdpCommand('Page.bringToFront', {}, targetId).catch(() => undefined);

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

          const hitLabel = beforeProbe
            ? await evalCdpJson<string>(
                deps.hostBrowser.cdpCommand,
                `(() => {
                  const el = document.elementFromPoint(${x}, ${y});
                  if (!el) return '';
                  const txt = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
                  return el.tagName.toLowerCase() + (txt ? ':' + txt : '');
                })()`,
                targetId,
              )
            : null;

          await deps.hostBrowser
            .cdpCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, targetId)
            .catch(() => null);
          await deps.hostBrowser.cdpCommand(
            'Input.dispatchMouseEvent',
            { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
            targetId,
          );
          const rel = await deps.hostBrowser.cdpCommand(
            'Input.dispatchMouseEvent',
            { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
            targetId,
          );

          if (beforeProbe && settleDelayMs > 0) {
            await sleep(settleDelayMs);
          }
          const afterProbe = beforeProbe
            ? await probeInteractivePage(deps.hostBrowser.cdpCommand, targetId)
            : null;
          await notifyVisualMutation();

          return {
            ok: rel.ok,
            actionSeq,
            action: 'click',
            x,
            y,
            ...(hitLabel ? { clickedElement: redactSecretText(hitLabel).slice(0, 80) } : {}),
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
          const ins = await deps.hostBrowser.cdpCommand(
            'Input.insertText',
            { text: input.text },
            targetId,
          );
          if (beforeProbe && settleDelayMs > 0) {
            await sleep(settleDelayMs);
          }
          const afterProbe = beforeProbe
            ? await probeInteractivePage(deps.hostBrowser.cdpCommand, targetId)
            : null;
          await notifyVisualMutation();
          return {
            ok: ins.ok,
            actionSeq,
            action: 'type',
            elapsedMs: Date.now() - startedAt,
            ...formatGroundedProbeFields(beforeProbe, afterProbe),
          };
        }

        if (input.action === 'key') {
          const rawKey = (input.key ?? '').trim();
          if (!rawKey) {
            return {
              ok: false,
              actionSeq,
              action: 'key',
              error: 'missing_key',
              elapsedMs: Date.now() - startedAt,
            };
          }

          // Ensure document/game surface holds keyboard focus before dispatching key events
          if (beforeProbe) {
            await evalCdpJson(
              deps.hostBrowser.cdpCommand,
              `(() => {
                if (typeof window.focus === 'function') window.focus();
                const a = document.activeElement;
                if (!a || a === document.documentElement) {
                  const c = document.querySelector('canvas, [tabindex]');
                  if (c && typeof c.focus === 'function') c.focus({ preventScroll: true });
                  else if (document.body && typeof document.body.focus === 'function') document.body.focus({ preventScroll: true });
                }
                return true;
              })()`,
              targetId,
            );
          }

          const mapped =
            CDP_KEY_MAP[rawKey.toLowerCase()] ??
            (rawKey.length === 1
              ? {
                  key: rawKey,
                  code: /^[a-z]$/i.test(rawKey) ? `Key${rawKey.toUpperCase()}` : '',
                  vk: rawKey.toUpperCase().charCodeAt(0),
                  text: rawKey,
                }
              : { key: rawKey, code: rawKey, vk: 0 });
          await deps.hostBrowser.cdpCommand(
            'Input.dispatchKeyEvent',
            {
              type: mapped.text ? 'rawKeyDown' : 'keyDown',
              key: mapped.key,
              ...(mapped.code ? { code: mapped.code } : {}),
              ...(mapped.vk
                ? { windowsVirtualKeyCode: mapped.vk, nativeVirtualKeyCode: mapped.vk }
                : {}),
            },
            targetId,
          );
          if (mapped.text) {
            await deps.hostBrowser.cdpCommand(
              'Input.dispatchKeyEvent',
              { type: 'char', text: mapped.text, key: mapped.key },
              targetId,
            );
          }
          const up = await deps.hostBrowser.cdpCommand(
            'Input.dispatchKeyEvent',
            {
              type: 'keyUp',
              key: mapped.key,
              ...(mapped.code ? { code: mapped.code } : {}),
              ...(mapped.vk
                ? { windowsVirtualKeyCode: mapped.vk, nativeVirtualKeyCode: mapped.vk }
                : {}),
            },
            targetId,
          );

          if (beforeProbe && settleDelayMs > 0) {
            await sleep(settleDelayMs);
          }
          const afterProbe = beforeProbe
            ? await probeInteractivePage(deps.hostBrowser.cdpCommand, targetId)
            : null;
          await notifyVisualMutation();

          return {
            ok: up.ok,
            actionSeq,
            action: 'key',
            key: rawKey,
            elapsedMs: Date.now() - startedAt,
            ...formatGroundedProbeFields(beforeProbe, afterProbe),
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

      if (input.action === 'key') {
        const key = (input.key ?? '').trim();
        if (!key) {
          return {
            ok: false,
            actionSeq,
            action: 'key',
            error: 'missing_key',
            elapsedMs: Date.now() - startedAt,
          };
        }
        await shadow.pointerAction({ action: 'key', key });
        if (beforeHash && settleDelayMs > 0) {
          await sleep(settleDelayMs);
        }
        const afterHash = beforeHash ? await captureShadowHash(shadow) : null;
        const uiChanged = beforeHash && afterHash ? beforeHash !== afterHash : undefined;
        await notifyVisualMutation();
        return {
          ok: true,
          actionSeq,
          action: 'key',
          key,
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
        const x = Math.round(input.x);
        const y = Math.round(input.y);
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
