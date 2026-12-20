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

const FORBIDDEN_URL_SCHEME_RE =
  /^(?:javascript|data|vbscript|blob|chrome|chrome-extension|devtools|view-source):/i;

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
  const notifyVisualMutation = (): void => {
    if (isExplicitPrivacyTakeoverActive(deps.arbiter)) return;
    try {
      const maybe = deps.onAfterVisualMutation?.();
      if (maybe && typeof (maybe as Promise<void>).catch === 'function') {
        void (maybe as Promise<void>).catch(() => undefined);
      }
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
                  error: redactSecretText(navOutcome.res.error ?? 'navigation_failed'),
                  elapsedMs: Date.now() - startedAt,
                };
              }
              if (navOutcome.res.result?.errorText) {
                return {
                  ok: false,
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

        notifyVisualMutation();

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
            app: 'chromium',
            error: redactSecretText(res.error ?? 'launch_failed'),
            elapsedMs: Date.now() - startedAt,
          };
        }
        notifyVisualMutation();
        return {
          ok: true,
          app: 'chromium',
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (!deps.vm) {
        return {
          ok: false,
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
      notifyVisualMutation();
      setTimeout(() => notifyVisualMutation(), 220).unref?.();

      return {
        ok: res.ok,
        app: res.app ?? resolvedApp,
        alreadyRunning: Boolean(res.alreadyRunning),
        elapsedMs: Date.now() - startedAt,
        ...(res.error ? { error: redactSecretText(res.error) } : {}),
      };
    },

    async browserAction(input: GeminiLiveBrowserActionInput): Promise<Record<string, unknown>> {
      const startedAt = Date.now();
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
          action: input.action,
          error: 'cdp_unavailable',
          elapsedMs: Date.now() - startedAt,
        };
      }

      const targets = await cdpBackend.cdpTargets();
      const targetId = pickPrimaryPageTarget(targets)?.targetId;

      if (input.action === 'read_page') {
        const raw = await evalCdpJson<RawDomPageSummary>(
          cdpBackend.cdpCommand,
          READ_PAGE_SUMMARY_EXPR,
          targetId,
        );
        if (!raw) {
          return {
            ok: false,
            action: 'read_page',
            error: 'no_active_page',
            elapsedMs: Date.now() - startedAt,
          };
        }
        const clean = sanitizeCompactPageSummary(raw);
        return {
          ok: true,
          action: 'read_page',
          elapsedMs: Date.now() - startedAt,
          url: clean.url,
          title: clean.title,
          headings: clean.headings,
          topItems: clean.topItems,
          ...(clean.textPreview ? { textPreview: clean.textPreview } : {}),
        };
      }

      if (input.action === 'scroll') {
        const dir = input.direction === 'up' ? 'up' : 'down';
        const mag = Math.max(40, Math.min(4_000, Math.round(input.amount || 560)));
        const delta = dir === 'up' ? -mag : mag;
        const scrollExpr = `(() => {
          window.scrollBy({ top: ${delta}, behavior: 'instant' });
          return {
            url: location.href || '',
            title: String(document.title || '').replace(/\\s+/g, ' ').trim().slice(0, 160),
            scrollY: Math.round(window.scrollY || 0),
            maxScrollY: Math.max(0, Math.round((document.documentElement?.scrollHeight || 0) - window.innerHeight)),
          };
        })()`;
        const scrolled = await evalCdpJson<{
          url: string;
          title: string;
          scrollY: number;
          maxScrollY: number;
        }>(cdpBackend.cdpCommand, scrollExpr, targetId);
        notifyVisualMutation();
        if (!scrolled) {
          return {
            ok: false,
            action: 'scroll',
            error: 'scroll_eval_failed',
            elapsedMs: Date.now() - startedAt,
          };
        }
        return {
          ok: true,
          action: 'scroll',
          direction: dir,
          scrollY: scrolled.scrollY,
          maxScrollY: scrolled.maxScrollY,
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
            action: 'click_text',
            error: 'missing_text',
            elapsedMs: Date.now() - startedAt,
          };
        }
        const clickExpr = `((needleRaw) => {
          const needle = String(needleRaw || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          if (!needle) return { found: false };
          const isVisible = (el) => {
            const r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) return false;
            const st = window.getComputedStyle(el);
            return st.visibility !== 'hidden' && st.display !== 'none';
          };
          const candidates = Array.from(
            document.querySelectorAll(
              'a, button, [role="button"], [role="link"], input[type="submit"], input[type="button"], summary',
            ),
          );
          let best = null;
          let bestRank = 99;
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
            if (!label) continue;
            const lower = label.toLowerCase();
            let rank = 99;
            if (lower === needle) rank = 0;
            else if (lower.startsWith(needle)) rank = 1;
            else if (lower.includes(needle)) rank = 2;
            if (rank < bestRank) {
              best = el;
              bestRank = rank;
              bestLabel = label;
              if (rank === 0) break;
            }
          }
          if (!best) return { found: false };
          const prevUrl = location.href || '';
          best.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          best.click();
          return {
            found: true,
            clickedText: bestLabel.slice(0, 160),
            prevUrl,
          };
        })(${JSON.stringify(query)})`;

        const clicked = await evalCdpJson<{
          found: boolean;
          clickedText?: string;
          prevUrl?: string;
        }>(cdpBackend.cdpCommand, clickExpr, targetId);

        if (!clicked?.found) {
          return {
            ok: false,
            action: 'click_text',
            error: 'target_text_not_found',
            elapsedMs: Date.now() - startedAt,
          };
        }

        // Wait `<= 400ms` for navigation or DOM title update
        let finalUrl = clicked.prevUrl ?? '';
        let finalTitle = '';
        const deadline = startedAt + 380;
        while (Date.now() < deadline) {
          const probe = await evalCdpJson<{ readyState: string; url: string; title: string }>(
            cdpBackend.cdpCommand,
            `({ readyState: document.readyState || 'complete', url: location.href || '', title: String(document.title || '').replace(/\\s+/g, ' ').trim().slice(0, 180) })`,
            targetId,
          );
          if (probe) {
            finalUrl = probe.url || finalUrl;
            finalTitle = probe.title || finalTitle;
            if (probe.readyState !== 'loading' && (finalUrl !== clicked.prevUrl || Date.now() - startedAt >= 45)) {
              break;
            }
          }
          if (Date.now() + 45 >= deadline) break;
          await sleep(45);
        }

        notifyVisualMutation();
        return {
          ok: true,
          action: 'click_text',
          clickedText: redactSecretText(clicked.clickedText ?? query).slice(0, 160),
          url: redactSecretText(finalUrl).slice(0, 320),
          title: redactSecretText(finalTitle).slice(0, 180),
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (input.action === 'reload') {
        const res = await cdpBackend.cdpCommand('Page.reload', {}, targetId);
        notifyVisualMutation();
        return {
          ok: res.ok,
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
        notifyVisualMutation();
        return {
          ok: nav.ok,
          action: input.action,
          url: redactSecretText(targetEntry.url ?? '').slice(0, 320),
          title: redactSecretText(targetEntry.title ?? '').slice(0, 180),
          elapsedMs: Date.now() - startedAt,
          ...(nav.error ? { error: redactSecretText(nav.error) } : {}),
        };
      }

      return {
        ok: false,
        error: 'unsupported_browser_action',
        elapsedMs: Date.now() - startedAt,
      };
    },

    async desktopInput(input: GeminiLiveDesktopInput): Promise<Record<string, unknown>> {
      const startedAt = Date.now();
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

        if (input.action === 'click') {
          if (typeof input.x !== 'number' || typeof input.y !== 'number') {
            return {
              ok: false,
              action: 'click',
              error: 'missing_coordinates',
              elapsedMs: Date.now() - startedAt,
            };
          }
          const x = Math.round(input.x);
          const y = Math.round(input.y);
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
          notifyVisualMutation();
          return {
            ok: rel.ok,
            action: 'click',
            x,
            y,
            elapsedMs: Date.now() - startedAt,
          };
        }

        if (input.action === 'type') {
          if (!input.text) {
            return {
              ok: false,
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
          notifyVisualMutation();
          return {
            ok: ins.ok,
            action: 'type',
            elapsedMs: Date.now() - startedAt,
          };
        }

        if (input.action === 'key') {
          const rawKey = (input.key ?? '').trim();
          if (!rawKey) {
            return {
              ok: false,
              action: 'key',
              error: 'missing_key',
              elapsedMs: Date.now() - startedAt,
            };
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
              ...(mapped.vk ? { windowsVirtualKeyCode: mapped.vk, nativeVirtualKeyCode: mapped.vk } : {}),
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
              ...(mapped.vk ? { windowsVirtualKeyCode: mapped.vk, nativeVirtualKeyCode: mapped.vk } : {}),
            },
            targetId,
          );
          notifyVisualMutation();
          return {
            ok: up.ok,
            action: 'key',
            key: rawKey,
            elapsedMs: Date.now() - startedAt,
          };
        }
      }

      if (!shadow) {
        return {
          ok: false,
          action: input.action,
          error: 'shadow_compositor_unavailable',
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (input.action === 'key') {
        const key = (input.key ?? '').trim();
        if (!key) {
          return {
            ok: false,
            action: 'key',
            error: 'missing_key',
            elapsedMs: Date.now() - startedAt,
          };
        }
        await shadow.pointerAction({ action: 'key', key });
        notifyVisualMutation();
        return {
          ok: true,
          action: 'key',
          key,
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (input.action === 'click') {
        if (typeof input.x !== 'number' || typeof input.y !== 'number') {
          return {
            ok: false,
            action: 'click',
            error: 'missing_coordinates',
            elapsedMs: Date.now() - startedAt,
          };
        }
        const x = Math.round(input.x);
        const y = Math.round(input.y);
        await shadow.pointerAction({ action: 'click', x, y });
        notifyVisualMutation();
        return {
          ok: true,
          action: 'click',
          x,
          y,
          elapsedMs: Date.now() - startedAt,
        };
      }

      if (input.action === 'type') {
        if (typeof input.text !== 'string' || input.text.length === 0) {
          return {
            ok: false,
            action: 'type',
            error: 'missing_text',
            elapsedMs: Date.now() - startedAt,
          };
        }
        await shadow.typeText(input.text);
        notifyVisualMutation();
        return {
          ok: true,
          action: 'type',
          elapsedMs: Date.now() - startedAt,
        };
      }

      return {
        ok: false,
        error: 'unsupported_desktop_input_action',
        elapsedMs: Date.now() - startedAt,
      };
    },
  };
}
