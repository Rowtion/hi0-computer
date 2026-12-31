import type { OffscreenPageVerificationResult } from './deliverable-quality-gate.js';
import { redactSecretText } from './redaction.js';

export const OFFSCREEN_PROBE_BLANK_URL = 'about:blank#__hi0_offscreen_probe=1';
export const DEFAULT_OFFSCREEN_POOL_IDLE_TTL_MS = 30_000;

export interface OffscreenInspectAction {
  type: 'eval' | 'click' | 'type' | 'wait';
  selector?: string;
  expression?: string;
  text?: string;
  ms?: number;
}

export interface OffscreenViewportSpec {
  width: number;
  height: number;
}

export interface OffscreenInspectOptions {
  timeoutMs?: number;
  width?: number;
  height?: number;
  widths?: readonly number[];
  viewports?: readonly OffscreenViewportSpec[];
  theme?: 'light' | 'dark';
  captureScreenshot?: boolean;
  captureFrames?: number;
  frameDelayMs?: number;
  measureFps?: boolean;
  screenshotFormat?: 'jpeg' | 'png';
  actions?: readonly OffscreenInspectAction[];
}

export interface OffscreenInspectEvalResult {
  readyState: string;
  visibleTextLength: number;
  visualElementCount: number;
  bodyHeight: number;
  brokenImages: string[];
  horizontalOverflow: boolean;
  zeroSizeVisuals: number;
  canvasCount?: number;
  nonBlankCanvasCount?: number;
  webgpuAvailable?: boolean;
  webglAvailable?: boolean;
  measuredFps?: number;
}

export interface PooledOffscreenTargetEntry {
  targetId: string;
  sessionId: string;
}

interface InternalPooledEntry extends PooledOffscreenTargetEntry {
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Bounded warm pool of pre-fenced offscreen Chromium probe targets.
 * Idle targets are evicted after `idleTtlMs` (default 30s) and drained on browser stop/disconnect.
 */
export class OffscreenTargetPool {
  private readonly maxSize: number;
  private readonly entries: InternalPooledEntry[] = [];

  constructor(maxSize: number) {
    this.maxSize = Math.max(0, Math.floor(maxSize));
  }

  get size(): number {
    return this.entries.length;
  }

  has(targetId: string): boolean {
    return this.entries.some((e) => e.targetId === targetId);
  }

  checkout(isAlive: (entry: PooledOffscreenTargetEntry) => boolean): PooledOffscreenTargetEntry | null {
    while (this.entries.length > 0) {
      const entry = this.entries.pop()!;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      if (isAlive(entry)) {
        return { targetId: entry.targetId, sessionId: entry.sessionId };
      }
    }
    return null;
  }

  checkin(
    entry: PooledOffscreenTargetEntry,
    idleTtlMs: number,
    onEvict: (targetId: string) => void,
  ): boolean {
    if (this.maxSize <= 0 || idleTtlMs <= 0) {
      onEvict(entry.targetId);
      return false;
    }
    // Avoid duplicates
    this.remove(entry.targetId);
    if (this.entries.length >= this.maxSize) {
      onEvict(entry.targetId);
      return false;
    }
    const pooled: InternalPooledEntry = {
      targetId: entry.targetId,
      sessionId: entry.sessionId,
      idleTimer: null,
    };
    const timer = setTimeout(() => {
      if (this.remove(entry.targetId)) {
        onEvict(entry.targetId);
      }
    }, Math.max(1, Math.round(idleTtlMs)));
    timer.unref?.();
    pooled.idleTimer = timer;
    this.entries.push(pooled);
    return true;
  }

  remove(targetId: string): boolean {
    const idx = this.entries.findIndex((e) => e.targetId === targetId);
    if (idx === -1) return false;
    const [removed] = this.entries.splice(idx, 1);
    if (removed?.idleTimer) {
      clearTimeout(removed.idleTimer);
      removed.idleTimer = null;
    }
    return true;
  }

  drain(): PooledOffscreenTargetEntry[] {
    const drained: PooledOffscreenTargetEntry[] = [];
    while (this.entries.length > 0) {
      const entry = this.entries.pop()!;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      drained.push({ targetId: entry.targetId, sessionId: entry.sessionId });
    }
    return drained;
  }
}

export function normalizeInspectViewports(
  options?: Pick<OffscreenInspectOptions, 'width' | 'height' | 'widths' | 'viewports'>,
): OffscreenViewportSpec[] {
  if (Array.isArray(options?.viewports) && options.viewports.length > 0) {
    return options.viewports.slice(0, 6).map((vp) => ({
      width: Math.max(320, Math.min(2560, Math.round(vp.width))),
      height: Math.max(320, Math.min(1800, Math.round(vp.height))),
    }));
  }
  if (Array.isArray(options?.widths) && options.widths.length > 0) {
    return options.widths.slice(0, 6).map((w) => {
      const width = Math.max(320, Math.min(2560, Math.round(w)));
      return { width, height: width <= 500 ? 840 : 800 };
    });
  }
  return [
    {
      width: Math.max(320, Math.min(2560, Math.round(options?.width ?? 1280))),
      height: Math.max(320, Math.min(1800, Math.round(options?.height ?? 800))),
    },
  ];
}

export function buildCombinedInspectExpression(params: {
  width: number;
  applyTheme: 'light' | 'dark' | undefined;
  needCapabilityProbe: boolean;
  measureFps: boolean;
  blankWaitMs: number;
  loadWaitMs: number;
}): string {
  const themeLiteral =
    params.applyTheme === 'light' || params.applyTheme === 'dark'
      ? JSON.stringify(params.applyTheme)
      : 'null';
  const needCapStr = params.needCapabilityProbe ? 'true' : 'false';
  const measureFpsStr = params.measureFps ? 'true' : 'false';

  return `(() => new Promise((resolve) => {
            const themeVal = ${themeLiteral};
            if (themeVal && document.documentElement) {
              document.documentElement.dataset.theme = themeVal;
            }
            const sampleDom = () => {
              const body = document.body;
              const txt = String(body ? (body.innerText || body.textContent || '') : '').replace(/\\s+/g, ' ').trim();
              const visEls = Array.from(document.querySelectorAll('canvas, svg, img, video, iframe, table, button, input, select'));
              const imgs = Array.from(document.querySelectorAll('img'));
              const brokenImages = imgs
                .filter((im) => im.complete && im.naturalWidth === 0 && im.getAttribute('src'))
                .map((im) => String(im.getAttribute('src') || '').slice(0, 140))
                .slice(0, 10);
              const zeroSizeVisuals = Array.from(document.querySelectorAll('canvas, svg')).filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width <= 0 || r.height <= 0;
              }).length;
              const docEl = document.documentElement;
              const overflow = Boolean(docEl && docEl.scrollWidth > (window.innerWidth || ${params.width}) + 4);
              const rect = body && typeof body.getBoundingClientRect === 'function' ? body.getBoundingClientRect() : { height: 0 };
              return {
                readyState: document.readyState || 'loading',
                visibleTextLength: txt.length,
                visualElementCount: visEls.length,
                bodyHeight: Math.round(Math.max(rect.height || 0, docEl?.scrollHeight || 0)),
                brokenImages,
                horizontalOverflow: overflow,
                zeroSizeVisuals,
              };
            };
            const finishWithGraphics = (domMetrics) => {
              const canvases = Array.from(document.querySelectorAll('canvas'));
              let webgpuAvailable;
              let webglAvailable;
              if (${needCapStr}) {
                webgpuAvailable = Boolean(typeof navigator !== 'undefined' && 'gpu' in navigator && navigator.gpu);
                webglAvailable = false;
                try {
                  const probe = document.createElement('canvas');
                  webglAvailable = Boolean(probe.getContext('webgl2') || probe.getContext('webgl'));
                } catch (_) {}
              }
              const capFields = ${needCapStr}
                ? { webgpuAvailable, webglAvailable }
                : {};
              if (canvases.length === 0) {
                resolve({ ...domMetrics, canvasCount: 0, nonBlankCanvasCount: 0, ...capFields });
                return;
              }
              const sampleCanvases = () => {
                let nonBlank = 0;
                const tmp = document.createElement('canvas');
                tmp.width = 24;
                tmp.height = 24;
                const tctx = tmp.getContext('2d', { willReadFrequently: true });
                for (const c of canvases) {
                  const r = c.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0 || c.width <= 0 || c.height <= 0) continue;
                  let painted = false;
                  if (tctx) {
                    try {
                      tctx.clearRect(0, 0, 24, 24);
                      tctx.drawImage(c, 0, 0, 24, 24);
                      const data = tctx.getImageData(0, 0, 24, 24).data;
                      const firstR = data[0], firstG = data[1], firstB = data[2];
                      let hasAlpha = false, hasVariance = false;
                      for (let i = 0; i < data.length; i += 4) {
                        if (data[i + 3] > 0) hasAlpha = true;
                        if (Math.abs(data[i] - firstR) > 3 || Math.abs(data[i + 1] - firstG) > 3 || Math.abs(data[i + 2] - firstB) > 3) {
                          hasVariance = true;
                          break;
                        }
                      }
                      if (hasAlpha && hasVariance) painted = true;
                    } catch (_) {}
                  }
                  if (painted) nonBlank += 1;
                }
                return nonBlank;
              };
              if (!${measureFpsStr}) {
                if (typeof requestAnimationFrame === 'function') {
                  let settled = false;
                  const done = () => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(guard);
                    resolve({
                      ...domMetrics,
                      canvasCount: canvases.length,
                      nonBlankCanvasCount: sampleCanvases(),
                      ...capFields,
                    });
                  };
                  const guard = setTimeout(done, document.hidden ? 16 : 32);
                  requestAnimationFrame(done);
                } else {
                  resolve({
                    ...domMetrics,
                    canvasCount: canvases.length,
                    nonBlankCanvasCount: sampleCanvases(),
                    ...capFields,
                  });
                }
                return;
              }
              const t0 = performance.now();
              let frames = 0;
              let done = false;
              const completeCanvas = () => {
                if (done) return;
                done = true;
                clearTimeout(fpsGuard);
                const elapsed = performance.now() - t0;
                const fps = frames > 0 && elapsed > 10 ? Math.round((frames * 1000) / elapsed) : undefined;
                resolve({
                  ...domMetrics,
                  canvasCount: canvases.length,
                  nonBlankCanvasCount: sampleCanvases(),
                  ...capFields,
                  ...(fps !== undefined ? { measuredFps: fps } : {}),
                });
              };
              const fpsGuard = setTimeout(completeCanvas, document.hidden ? 30 : 260);
              const tick = () => {
                if (done) return;
                frames += 1;
                const elapsed = performance.now() - t0;
                if (frames >= 6 || elapsed >= 220) {
                  completeCanvas();
                  return;
                }
                requestAnimationFrame(tick);
              };
              if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(tick);
              } else {
                completeCanvas();
              }
            };
            const afterFrame = (cb) => {
              if (!document.hidden && typeof requestAnimationFrame === 'function') {
                let ran = false;
                const run = () => {
                  if (ran) return;
                  ran = true;
                  clearTimeout(guard);
                  cb();
                };
                const guard = setTimeout(run, 32);
                requestAnimationFrame(run);
              } else {
                setTimeout(cb, 16);
              }
            };
            const runSample = () => {
              afterFrame(() => {
                const initial = sampleDom();
                const maxWait = ${params.blankWaitMs};
                if (
                  initial.readyState === 'complete' &&
                  initial.visibleTextLength === 0 &&
                  initial.visualElementCount === 0 &&
                  maxWait > 0 &&
                  typeof MutationObserver === 'function'
                ) {
                  const targetNode = document.body || document.documentElement;
                  if (targetNode) {
                    let settled = false;
                    let obs = null;
                    const finalize = (m) => {
                      if (settled) return;
                      settled = true;
                      clearTimeout(obsTimer);
                      if (obs) {
                        try { obs.disconnect(); } catch (_) {}
                      }
                      finishWithGraphics(m);
                    };
                    const obsTimer = setTimeout(() => {
                      finalize(sampleDom());
                    }, maxWait);
                    obs = new MutationObserver(() => {
                      const next = sampleDom();
                      if (next.visibleTextLength > 0 || next.visualElementCount > 0) {
                        finalize(next);
                      }
                    });
                    try {
                      obs.observe(targetNode, { childList: true, subtree: true, characterData: true });
                      return;
                    } catch (_) {
                      clearTimeout(obsTimer);
                    }
                  }
                }
                finishWithGraphics(initial);
              });
            };
            if (document.readyState === 'complete' || ${params.loadWaitMs} <= 0) {
              runSample();
            } else {
              let readyDone = false;
              const onReady = () => {
                if (readyDone) return;
                readyDone = true;
                clearTimeout(readyTimer);
                window.removeEventListener('load', onReady);
                runSample();
              };
              const readyTimer = setTimeout(onReady, ${params.loadWaitMs});
              window.addEventListener('load', onReady, { once: true });
            }
          }))()`;
}

type ActionResultItem = NonNullable<OffscreenPageVerificationResult['actionResults']>[number];

function formatActionLabel(step: OffscreenInspectAction): string {
  if (step.type === 'click') return `click(${step.selector ?? ''})`;
  if (step.type === 'type') return `type(${step.selector ?? ''})`;
  if (step.type === 'wait') {
    const ms = Math.max(10, Math.min(2_000, Math.round(step.ms ?? 150)));
    return `wait(${ms}ms)`;
  }
  return 'eval';
}

function buildBatchedActionExpression(
  batch: readonly OffscreenInspectAction[],
  applyTheme: 'light' | 'dark' | undefined,
  settleFrame: boolean,
): string {
  const themeStmt =
    applyTheme === 'light' || applyTheme === 'dark'
      ? `if (document.documentElement) document.documentElement.dataset.theme = ${JSON.stringify(applyTheme)};`
      : '';
  const serializedBatch = JSON.stringify(
    batch.map((step) => ({
      type: step.type,
      selector: step.selector,
      expression: step.expression,
      text: step.text ?? '',
    })),
  );
  const settleStmt = settleFrame
    ? `await new Promise((resolve) => {
        if (!document.hidden && typeof requestAnimationFrame === 'function') {
          let done = false;
          const finish = () => { if (done) return; done = true; clearTimeout(guard); resolve(undefined); };
          const guard = setTimeout(finish, 32);
          requestAnimationFrame(finish);
        } else {
          setTimeout(() => resolve(undefined), 16);
        }
      });`
    : '';

  return `(async () => {
    ${themeStmt}
    const __steps = ${serializedBatch};
    const __results = [];
    for (const __step of __steps) {
      if (__step.type === 'eval' && typeof __step.expression === 'string') {
        try {
          const __val = await (0, eval)(__step.expression);
          __results.push({ action: 'eval', ok: true, value: __val });
        } catch (__err) {
          const __msg = __err && typeof __err === 'object' && 'stack' in __err && __err.stack
            ? String(__err.stack)
            : String(__err);
          __results.push({ action: 'eval', ok: false, error: __msg });
        }
        continue;
      }
      if (__step.type === 'click' && typeof __step.selector === 'string') {
        try {
          const __el = document.querySelector(__step.selector);
          if (!__el) {
            __results.push({ action: 'click(' + __step.selector + ')', ok: false, error: 'Element not found' });
          } else {
            __el.click();
            __results.push({ action: 'click(' + __step.selector + ')', ok: true });
          }
        } catch (__err) {
          __results.push({ action: 'click(' + __step.selector + ')', ok: false, error: String(__err) });
        }
        continue;
      }
      if (__step.type === 'type' && typeof __step.selector === 'string') {
        try {
          const __el = document.querySelector(__step.selector);
          if (!__el) {
            __results.push({ action: 'type(' + __step.selector + ')', ok: false, error: 'Element not found' });
          } else {
            __el.focus();
            if ('value' in __el) {
              __el.value = __step.text;
              __el.dispatchEvent(new Event('input', { bubbles: true }));
              __el.dispatchEvent(new Event('change', { bubbles: true }));
            }
            __results.push({ action: 'type(' + __step.selector + ')', ok: true });
          }
        } catch (__err) {
          __results.push({ action: 'type(' + __step.selector + ')', ok: false, error: String(__err) });
        }
      }
    }
    ${settleStmt}
    return __results;
  })()`;
}

/**
 * Runs interactive offscreen actions by batching consecutive `eval`, `click`, and `type` steps
 * into a single `Runtime.evaluate` call (splitting only at explicit `wait` steps) and settling
 * on a `requestAnimationFrame` instead of an unconditional 80 ms sleep.
 */
export async function runBatchedOffscreenActions(params: {
  steps: readonly OffscreenInspectAction[];
  theme: 'light' | 'dark' | undefined;
  sessionId: string;
  sendRaw: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ) => Promise<unknown>;
  onCdpError?: () => void;
}): Promise<ActionResultItem[]> {
  const steps = params.steps.slice(0, 12);
  const results: ActionResultItem[] = [];
  let themeApplied = !(params.theme === 'light' || params.theme === 'dark');

  let idx = 0;
  while (idx < steps.length) {
    const step = steps[idx]!;
    if (step.type === 'wait') {
      if (!themeApplied && params.theme) {
        await params
          .sendRaw(
            'Runtime.evaluate',
            {
              expression: `if (document.documentElement) document.documentElement.dataset.theme = ${JSON.stringify(params.theme)};`,
            },
            params.sessionId,
            1_000,
          )
          .catch(() => {
            params.onCdpError?.();
          });
        themeApplied = true;
      }
      const ms = Math.max(10, Math.min(2_000, Math.round(step.ms ?? 150)));
      await new Promise((r) => setTimeout(r, ms));
      results.push({ action: `wait(${ms}ms)`, ok: true });
      idx += 1;
      continue;
    }

    const batch: OffscreenInspectAction[] = [];
    while (idx < steps.length && steps[idx]!.type !== 'wait') {
      const s = steps[idx]!;
      if (
        (s.type === 'eval' && typeof s.expression === 'string') ||
        ((s.type === 'click' || s.type === 'type') && typeof s.selector === 'string')
      ) {
        batch.push(s);
      }
      idx += 1;
    }
    if (batch.length === 0) continue;

    const isFinalBatch = idx >= steps.length;
    const batchTheme = !themeApplied ? params.theme : undefined;
    themeApplied = true;

    const expr = buildBatchedActionExpression(batch, batchTheme, isFinalBatch);
    const batchTimeoutMs = Math.max(2_500, Math.min(6_000, batch.length * 1_500));

    let evalRes: {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    } | null = null;
    try {
      evalRes = (await params.sendRaw(
        'Runtime.evaluate',
        { expression: expr, returnByValue: true, awaitPromise: true },
        params.sessionId,
        batchTimeoutMs,
      )) as {
        result?: { value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      };
    } catch (err) {
      params.onCdpError?.();
      const errMsg = redactSecretText(String(err)).slice(0, 240);
      for (const s of batch) {
        results.push({ action: formatActionLabel(s), ok: false, error: errMsg });
      }
      continue;
    }

    if (evalRes?.exceptionDetails) {
      const errMsg = redactSecretText(
        evalRes.exceptionDetails.exception?.description ||
          evalRes.exceptionDetails.text ||
          'Eval failed',
      ).slice(0, 240);
      for (const s of batch) {
        results.push({ action: formatActionLabel(s), ok: false, error: errMsg });
      }
      continue;
    }

    const rawList = evalRes?.result?.value;
    if (Array.isArray(rawList)) {
      for (let i = 0; i < batch.length; i += 1) {
        const item = rawList[i] as
          | { action?: string; ok?: boolean; value?: unknown; error?: string }
          | undefined;
        const fallbackLabel = formatActionLabel(batch[i]!);
        if (!item || typeof item !== 'object') {
          results.push({ action: fallbackLabel, ok: false, error: 'Missing action result' });
          continue;
        }
        const ok = Boolean(item.ok);
        const entry: ActionResultItem = {
          action: typeof item.action === 'string' && item.action ? item.action : fallbackLabel,
          ok,
        };
        if (ok && 'value' in item && item.value !== undefined) {
          entry.value = item.value;
        }
        if (!ok && typeof item.error === 'string' && item.error.length > 0) {
          entry.error = redactSecretText(item.error).slice(0, 240);
        }
        results.push(entry);
      }
    } else if (batch.length === 1) {
      // Fallback compatibility if a mock returns a single value directly
      const single = batch[0]!;
      const label = formatActionLabel(single);
      if (single.type === 'eval') {
        results.push({ action: label, ok: true, value: rawList });
      } else {
        const obj = rawList as { ok?: boolean; error?: string } | null | undefined;
        results.push({
          action: label,
          ok: Boolean(obj?.ok),
          ...(obj?.error ? { error: redactSecretText(obj.error).slice(0, 240) } : {}),
        });
      }
    } else {
      for (const s of batch) {
        results.push({
          action: formatActionLabel(s),
          ok: false,
          error: 'Unexpected batched action response',
        });
      }
    }
  }

  return results;
}

export async function captureOffscreenPassScreenshots(params: {
  sessionId: string;
  totalShots: number;
  frameDelayMs: number;
  screenshotFormat: 'jpeg' | 'png';
  sendRaw: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ) => Promise<unknown>;
  onCdpError: () => void;
}): Promise<{ screenshotBase64?: string; extraScreenshotsBase64: string[] }> {
  let screenshotBase64: string | undefined;
  const extraScreenshotsBase64: string[] = [];
  for (let shotIdx = 0; shotIdx < params.totalShots; shotIdx += 1) {
    if (shotIdx > 0) {
      await new Promise((r) => setTimeout(r, params.frameDelayMs));
    }
    const cap = (await params
      .sendRaw(
        'Page.captureScreenshot',
        params.screenshotFormat === 'jpeg'
          ? { format: 'jpeg', quality: 82, fromSurface: true }
          : { format: 'png', fromSurface: true },
        params.sessionId,
        2_500,
      )
      .catch(() => {
        params.onCdpError();
        return null;
      })) as { data?: string } | null;
    if (typeof cap?.data === 'string' && cap.data.length > 0) {
      if (shotIdx === 0) screenshotBase64 = cap.data;
      else extraScreenshotsBase64.push(cap.data);
    }
  }
  return { screenshotBase64, extraScreenshotsBase64 };
}

export async function resetOffscreenTargetState(params: {
  sessionId: string;
  origin: string | null;
  browserContextId: string | null;
  sendRaw: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ) => Promise<unknown>;
}): Promise<boolean> {
  const cleanupCalls: Promise<unknown>[] = [];
  if (params.origin) {
    cleanupCalls.push(
      params
        .sendRaw(
          'Runtime.evaluate',
          {
            expression:
              '(() => { try { window.sessionStorage?.clear(); } catch (_) {} try { window.localStorage?.clear(); } catch (_) {} })()',
            returnByValue: true,
          },
          params.sessionId,
          1_000,
        )
        .catch(() => undefined),
    );
    cleanupCalls.push(
      params
        .sendRaw(
          'Storage.clearDataForOrigin',
          { origin: params.origin, storageTypes: 'all' },
          params.sessionId,
          1_500,
        )
        .catch(() => undefined),
    );
  }
  if (params.browserContextId) {
    cleanupCalls.push(
      params
        .sendRaw(
          'Storage.clearCookies',
          { browserContextId: params.browserContextId },
          undefined,
          1_500,
        )
        .catch(() => undefined),
    );
  }
  cleanupCalls.push(
    params
      .sendRaw('Emulation.clearDeviceMetricsOverride', {}, params.sessionId, 1_000)
      .catch(() => undefined),
  );
  cleanupCalls.push(
    params
      .sendRaw('Emulation.setEmulatedMedia', { features: [] }, params.sessionId, 1_000)
      .catch(() => undefined),
  );

  await Promise.all(cleanupCalls);

  try {
    const navRes = (await params.sendRaw(
      'Page.navigate',
      { url: OFFSCREEN_PROBE_BLANK_URL },
      params.sessionId,
      1_500,
    )) as { frameId?: string; errorText?: string } | undefined;
    if (!navRes || (typeof navRes.errorText === 'string' && navRes.errorText.length > 0)) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

export function buildOffscreenViewportResult(params: {
  width: number;
  theme: 'light' | 'dark' | undefined;
  screenshotMimeType: 'image/jpeg' | 'image/png';
  metrics: OffscreenInspectEvalResult | null;
  cachedCaps: { webglAvailable: boolean; webgpuAvailable: boolean } | null;
  consoleEntries: ReadonlyArray<{ level: string; text: string }>;
  failedNetworkEntries: ReadonlyArray<{ url: string; status?: number; errorText?: string }>;
  actionResults: NonNullable<OffscreenPageVerificationResult['actionResults']>;
  screenshotBase64?: string;
  extraScreenshotsBase64: string[];
}): OffscreenPageVerificationResult {
  const {
    width,
    theme,
    screenshotMimeType,
    metrics,
    cachedCaps,
    consoleEntries,
    failedNetworkEntries,
    actionResults,
    screenshotBase64,
    extraScreenshotsBase64,
  } = params;

  const hasGfx =
    metrics !== null &&
    (typeof metrics.canvasCount === 'number' ||
      (typeof metrics.webglAvailable === 'boolean' &&
        typeof metrics.webgpuAvailable === 'boolean'));
  const gfxMetrics = hasGfx
    ? {
        canvasCount: metrics!.canvasCount ?? 0,
        nonBlankCanvasCount: metrics!.nonBlankCanvasCount ?? 0,
        webgpuAvailable: metrics!.webgpuAvailable ?? cachedCaps?.webgpuAvailable ?? false,
        webglAvailable: metrics!.webglAvailable ?? cachedCaps?.webglAvailable ?? false,
        ...(metrics!.measuredFps !== undefined ? { measuredFps: metrics!.measuredFps } : {}),
      }
    : undefined;

  const exceptions = consoleEntries
    .filter((e) => e.level === 'exception')
    .map((e) => redactSecretText(e.text).slice(0, 240))
    .filter(Boolean);
  const consoleErrors = consoleEntries
    .filter((e) => e.level === 'error')
    .map((e) => redactSecretText(e.text).slice(0, 240))
    .filter(Boolean);
  const failedRequests = failedNetworkEntries.map((e) => ({
    url: redactSecretText(e.url).slice(0, 200),
    ...(e.status !== undefined ? { status: e.status } : {}),
    ...(e.errorText ? { errorText: redactSecretText(e.errorText).slice(0, 120) } : {}),
  }));

  const visibleTextLength = metrics?.visibleTextLength ?? 0;
  const visualElementCount = metrics?.visualElementCount ?? 0;
  const bodyHeight = metrics?.bodyHeight ?? 0;
  const brokenImages = metrics?.brokenImages ?? [];
  const horizontalOverflow = Boolean(metrics?.horizontalOverflow);
  const zeroSizeVisuals = metrics?.zeroSizeVisuals ?? 0;

  const reasons: string[] = [];
  if (exceptions.length > 0) {
    reasons.push(`Uncaught JS exception: ${exceptions.slice(0, 2).join(' | ')}`);
  }
  if (metrics?.readyState === 'complete' && visibleTextLength === 0 && visualElementCount === 0) {
    reasons.push('Page rendered completely blank (0 visible text and 0 visual elements).');
  }
  if (brokenImages.length > 0) {
    reasons.push(`Broken images (${brokenImages.length}): ${brokenImages.slice(0, 2).join(', ')}`);
  }

  return {
    ok: reasons.length === 0,
    exceptions,
    consoleErrors,
    failedRequests,
    brokenImages,
    horizontalOverflow,
    zeroSizeVisuals,
    visibleTextLength,
    visualElementCount,
    bodyHeight,
    width,
    ...(theme ? { theme } : {}),
    ...(gfxMetrics
      ? {
          canvasCount: gfxMetrics.canvasCount,
          nonBlankCanvasCount: gfxMetrics.nonBlankCanvasCount,
          webgpuAvailable: gfxMetrics.webgpuAvailable,
          webglAvailable: gfxMetrics.webglAvailable,
          ...(gfxMetrics.measuredFps !== undefined
            ? { measuredFps: gfxMetrics.measuredFps }
            : {}),
        }
      : {}),
    ...(screenshotBase64 ? { screenshotBase64 } : {}),
    ...(screenshotBase64 || extraScreenshotsBase64.length > 0 ? { screenshotMimeType } : {}),
    ...(extraScreenshotsBase64.length > 0 ? { extraScreenshotsBase64 } : {}),
    ...(actionResults.length > 0 ? { actionResults } : {}),
    ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
  };
}
