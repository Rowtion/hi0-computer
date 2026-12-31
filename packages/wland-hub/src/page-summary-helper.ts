import { withTimeoutOrNull } from './async-timeout.js';
import { buildCdpHelperKey } from './ui-commitment-guard.js';
import type { CdpCallOptions, CdpCommandResult } from './vm-driver.js';

export interface RawDomPageSummary {
  readyState?: string;
  url?: string;
  title?: string;
  headings?: string[];
  topItems?: string[];
  organicLinks?: string[];
  textPreview?: string;
}

export interface PageSummaryReadinessProbe {
  readyState?: string;
  url?: string;
}

export type PageSummaryCdpCommand = <R = unknown>(
  method: string,
  params?: Record<string, unknown>,
  targetId?: string,
  options?: CdpCallOptions,
) => Promise<CdpCommandResult<R>>;

export interface EvalCachedPageSummaryOptions {
  targetId?: string;
  timeoutMs?: number;
  awaitPromise?: boolean;
  /**
   * Stable object representing the browser/VM runner so warm-helper tracking persists
   * across `.bind()` wrappers and across hub modules sharing the same browser instance,
   * while remaining isolated per runner/test.
   */
  cacheScope?: object;
}

export interface EvalCachedPageSummaryResult {
  ok: boolean;
  value: RawDomPageSummary | null;
  timedOut?: boolean;
  error?: string;
}

const MISSING_HELPER_SENTINEL_KEY = '__hi0MissingHelper';
const JS_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const CONTEXT_DESTROYED_RE =
  /cannot find context|execution context was destroyed|context with specified id/i;
const CDP_TIMEOUT_RE = /timed?\s*out|aborted|timeout/i;
const MAX_CACHED_TARGETS_PER_SCOPE = 128;

/**
 * Reusable zero-argument DOM page summary extractor.
 *
 * Pre-filters chrome noise (`isChromeNoise`) and cheap `textContent` length checks
 * before invoking layout/style work (`isVisible` -> `getBoundingClientRect` / `getComputedStyle`)
 * or layout-forcing `el.innerText`.
 */
export const READ_PAGE_SUMMARY_HELPER_EXPR = `() => {
  const clean = (s, max = 180) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
  const hasMinText = (el, minLen) => {
    const raw = el.textContent;
    if (typeof raw !== 'string') return true;
    if (raw.length < minLen) return false;
    const t = raw.length <= 512 ? raw.trim() : raw.trimStart().slice(0, 512).trim();
    if (t.length < minLen) return false;
    return t.replace(/\\s+/g, ' ').length >= minLen;
  };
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
    if (isChromeNoise(el)) continue;
    if (!hasMinText(el, 2)) continue;
    if (!isVisible(el)) continue;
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
      if (isChromeNoise(el)) continue;
      if (!hasMinText(el, minLen)) continue;
      if (!isVisible(el)) continue;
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
}`;

export const READ_PAGE_SUMMARY_HELPER_KEY = buildCdpHelperKey(
  '__hi0ReadPageSummary',
  READ_PAGE_SUMMARY_HELPER_EXPR,
);

/**
 * Directly evaluable IIFE wrapper preserved for VM unit tests and external callers.
 */
export const READ_PAGE_SUMMARY_EXPR = `(${READ_PAGE_SUMMARY_HELPER_EXPR})()`;

/**
 * Compact readiness probe evaluated before full DOM extraction while tabs are loading,
 * blank, or still on `previousUrl`.
 */
export const PROBE_PAGE_SUMMARY_READINESS_EXPR = `({ readyState: document.readyState || 'loading', url: location.href || '' })`;

function formatGlobalHelperAccess(helperKey: string): string {
  return JS_IDENTIFIER_RE.test(helperKey)
    ? `globalThis.${helperKey}`
    : `globalThis[${JSON.stringify(helperKey)}]`;
}

const HELPER_ACCESS = formatGlobalHelperAccess(READ_PAGE_SUMMARY_HELPER_KEY);
const INSTALL_AND_CALL_EXPR = `(${HELPER_ACCESS}=(${READ_PAGE_SUMMARY_HELPER_EXPR}))()`;
const WARM_CALL_EXPR = `(f=>typeof f==='function'?f():{${MISSING_HELPER_SENTINEL_KEY}:true})(${HELPER_ACCESS})`;

const installedTargetsByScope = new WeakMap<object, Set<string>>();

function getInstalledTargets(scope: object): Set<string> {
  let set = installedTargetsByScope.get(scope);
  if (!set) {
    set = new Set<string>();
    installedTargetsByScope.set(scope, set);
  }
  return set;
}

function markTargetInstalled(scope: object, targetKey: string): void {
  const set = getInstalledTargets(scope);
  set.delete(targetKey);
  set.add(targetKey);
  if (set.size > MAX_CACHED_TARGETS_PER_SCOPE) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
}

function isMissingHelperSentinel(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)[MISSING_HELPER_SENTINEL_KEY] === true
  );
}

export function shouldDeferFullPageSummary(
  probe: PageSummaryReadinessProbe | null | undefined,
  expectedUrl: string,
  previousUrl: string | undefined,
  isBlankUrl: (rawUrl: string | null | undefined) => boolean,
): boolean {
  if (!probe || probe.readyState === 'loading') {
    return true;
  }
  if (isBlankUrl(probe.url) && !isBlankUrl(expectedUrl)) {
    return true;
  }
  if (
    previousUrl &&
    previousUrl !== expectedUrl &&
    probe.url &&
    probe.url === previousUrl
  ) {
    return true;
  }
  return false;
}

export async function evalPageSummaryReadinessProbe(
  cdpCommand: PageSummaryCdpCommand,
  options?: {
    targetId?: string;
    timeoutMs?: number;
    awaitPromise?: boolean;
  },
): Promise<PageSummaryReadinessProbe | null> {
  const targetId = options?.targetId;
  const timeoutMs = options?.timeoutMs;
  const awaitPromise = options?.awaitPromise ?? true;
  const evalParams: Record<string, unknown> = {
    expression: PROBE_PAGE_SUMMARY_READINESS_EXPR,
    returnByValue: true,
    ...(awaitPromise ? { awaitPromise: true } : {}),
  };
  try {
    const callPromise = cdpCommand<{
      result?: { value?: PageSummaryReadinessProbe };
      exceptionDetails?: { text?: string };
    }>(
      'Runtime.evaluate',
      evalParams,
      targetId,
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    );
    const res =
      timeoutMs !== undefined
        ? await withTimeoutOrNull(callPromise, timeoutMs)
        : await callPromise;
    if (!res || !res.ok || res.result?.exceptionDetails) {
      return null;
    }
    return res.result?.result?.value ?? null;
  } catch {
    return null;
  }
}

export async function evalCachedPageSummary(
  cdpCommand: PageSummaryCdpCommand,
  options?: EvalCachedPageSummaryOptions,
): Promise<EvalCachedPageSummaryResult> {
  const targetId = options?.targetId;
  const timeoutMs = options?.timeoutMs;
  const awaitPromise = options?.awaitPromise ?? true;
  const scope = options?.cacheScope ?? cdpCommand;
  const targetKey = targetId ?? '__default__';
  const installedTargets = getInstalledTargets(scope);
  const startedAt = Date.now();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const useWarm = attempt === 0 && installedTargets.has(targetKey);
    const expression = useWarm ? WARM_CALL_EXPR : INSTALL_AND_CALL_EXPR;
    const remainingTimeoutMs =
      timeoutMs !== undefined
        ? Math.max(50, timeoutMs - (Date.now() - startedAt))
        : undefined;
    const evalParams: Record<string, unknown> = {
      expression,
      returnByValue: true,
      ...(awaitPromise ? { awaitPromise: true } : {}),
    };

    let res: CdpCommandResult<{
      result?: { value?: RawDomPageSummary };
      exceptionDetails?: { text?: string };
    }> | null;
    try {
      const callPromise = cdpCommand<{
        result?: { value?: RawDomPageSummary };
        exceptionDetails?: { text?: string };
      }>(
        'Runtime.evaluate',
        evalParams,
        targetId,
        remainingTimeoutMs !== undefined ? { timeoutMs: remainingTimeoutMs } : undefined,
      );
      res =
        remainingTimeoutMs !== undefined
          ? await withTimeoutOrNull(callPromise, remainingTimeoutMs + 50)
          : await callPromise;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (useWarm && CONTEXT_DESTROYED_RE.test(errMsg)) {
        installedTargets.delete(targetKey);
        continue;
      }
      return {
        ok: false,
        value: null,
        timedOut: CDP_TIMEOUT_RE.test(errMsg),
        error: errMsg,
      };
    }

    if (!res) {
      return { ok: false, value: null, timedOut: true, error: 'timeout' };
    }
    if (!res.ok) {
      const errMsg = res.error ?? 'CDP Runtime.evaluate failed';
      if (useWarm && CONTEXT_DESTROYED_RE.test(errMsg)) {
        installedTargets.delete(targetKey);
        continue;
      }
      return {
        ok: false,
        value: null,
        timedOut: CDP_TIMEOUT_RE.test(errMsg),
        error: errMsg,
      };
    }
    if (res.result?.exceptionDetails) {
      if (useWarm) {
        installedTargets.delete(targetKey);
        continue;
      }
      return {
        ok: false,
        value: null,
        error: res.result.exceptionDetails.text ?? 'Page evaluation exception',
      };
    }

    const value = res.result?.result?.value ?? null;
    if (useWarm && isMissingHelperSentinel(value)) {
      installedTargets.delete(targetKey);
      continue;
    }

    if (!useWarm && value !== null) {
      markTargetInstalled(scope, targetKey);
    }
    return { ok: true, value };
  }

  return { ok: false, value: null, error: 'helper_reinstall_failed' };
}

export async function pollCachedPageSummary(
  cdpCommand: PageSummaryCdpCommand,
  options: {
    targetId?: string;
    expectedUrl: string;
    previousUrl?: string;
    deadline: number;
    pollIntervalMs: number;
    timeoutMs?: number;
    cacheScope?: object;
    isBlankUrl: (rawUrl: string | null | undefined) => boolean;
    isSummaryReady: (
      candidate: RawDomPageSummary | null | undefined,
      expectedUrl: string,
      previousUrl?: string,
    ) => boolean;
  },
): Promise<RawDomPageSummary | null> {
  const {
    targetId,
    expectedUrl,
    previousUrl,
    deadline,
    pollIntervalMs,
    timeoutMs,
    cacheScope,
    isBlankUrl,
    isSummaryReady,
  } = options;
  let rawSummary: RawDomPageSummary | null = null;
  let readinessPassed = false;
  do {
    if (!readinessPassed) {
      const probe = await evalPageSummaryReadinessProbe(cdpCommand, {
        targetId,
        timeoutMs,
      });
      if (shouldDeferFullPageSummary(probe, expectedUrl, previousUrl, isBlankUrl)) {
        if (Date.now() + pollIntervalMs >= deadline) break;
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        continue;
      }
      readinessPassed = true;
    }
    const summaryRes = await evalCachedPageSummary(cdpCommand, {
      targetId,
      timeoutMs,
      cacheScope,
    });
    const candidate = summaryRes.value;
    if (candidate) {
      rawSummary = candidate;
      if (isSummaryReady(candidate, expectedUrl, previousUrl)) {
        break;
      }
      if (shouldDeferFullPageSummary(candidate, expectedUrl, previousUrl, isBlankUrl)) {
        readinessPassed = false;
      }
    }
    if (Date.now() + pollIntervalMs >= deadline) break;
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  } while (Date.now() < deadline);

  if (!rawSummary) {
    const fallbackRes = await evalCachedPageSummary(cdpCommand, {
      targetId,
      timeoutMs,
      cacheScope,
    });
    if (fallbackRes.value) {
      rawSummary = fallbackRes.value;
    }
  }
  return rawSummary;
}
