export interface ScreencastJpegSnapshot {
  buffer: Buffer;
  updatedAt: number;
  live?: boolean;
  capturedAt?: number;
  targetId?: string;
  seq?: number;
  hash?: string;
  width?: number;
  height?: number;
  quality?: number;
  lastMutatedAt?: number;
  lastViewportResizeAt?: number;
}

export interface PngSpeedPolicyOptions {
  /** True when the PNG is decoded locally (e.g., viewport-local crop or sensitive-region redaction). */
  isIntermediate?: boolean;
  /** True for full-page `captureBeyondViewport` captures. */
  fullPage?: boolean;
  /** True when the caller asked to persist the direct PNG to disk via `saveAs`. */
  saveAs?: boolean;
  /** Optional explicit caller override. */
  optimizeForSpeed?: boolean;
}

/**
 * Size-aware CDP `optimizeForSpeed` policy for PNG captures:
 * - Always enabled for intermediate PNGs (cropped or redacted locally in Node, zero wire-size bloat).
 * - Enabled by default for direct viewport PNGs (small byte overhead for 12%-28% lower latency).
 * - Omitted by default for full-page (`captureBeyondViewport`) or disk (`saveAs`) PNGs unless opted in.
 */
export function shouldOptimizePngForSpeed(options: PngSpeedPolicyOptions): boolean {
  if (options.isIntermediate) return true;
  if (typeof options.optimizeForSpeed === 'boolean') return options.optimizeForSpeed;
  return !options.fullPage && !options.saveAs;
}

const MUTATING_PAGE_METHODS = new Set([
  'Page.navigate',
  'Page.reload',
  'Page.navigateToHistoryEntry',
  'Page.setDocumentContent',
  'Page.bringToFront',
  'Page.handleJavaScriptDialog',
  'Page.setBypassCSP',
]);

const MUTATING_DOM_METHODS = new Set([
  'DOM.focus',
  'DOM.setAttributeValue',
  'DOM.setAttributesAsText',
  'DOM.removeAttribute',
  'DOM.setNodeValue',
  'DOM.setNodeName',
  'DOM.setOuterHTML',
  'DOM.removeNode',
  'DOM.moveTo',
  'DOM.setFileInputFiles',
  'DOM.scrollIntoViewIfNeeded',
]);

const MUTATING_EMULATION_METHODS = new Set([
  'Emulation.setDeviceMetricsOverride',
  'Emulation.clearDeviceMetricsOverride',
  'Emulation.setEmulatedMedia',
  'Emulation.setDefaultBackgroundColorOverride',
  'Emulation.setPageScaleFactor',
  'Emulation.setScrollbarsHidden',
  'Emulation.setTouchEmulationEnabled',
]);

const MUTATING_CSS_METHODS = new Set(['CSS.setStyleTexts', 'CSS.addRule']);

/**
 * Classifies whether a CDP command can mutate visual, scroll, navigation, or DOM state on a tab.
 * Read-only sensitive-field probes are explicitly excluded so `ui_screenshot` does not invalidate
 * its own screencast cache immediately before checking it.
 */
export function isMutatingCdpCommand(
  method: string,
  params?: Record<string, unknown>,
): boolean {
  if (method.startsWith('Input.')) return true;
  if (MUTATING_PAGE_METHODS.has(method)) return true;
  if (MUTATING_DOM_METHODS.has(method)) return true;
  if (MUTATING_EMULATION_METHODS.has(method)) return true;
  if (MUTATING_CSS_METHODS.has(method)) return true;
  if (method === 'Runtime.callFunctionOn') return true;
  if (method === 'Runtime.evaluate') {
    const expr = typeof params?.expression === 'string' ? params.expression : '';
    if (expr.includes('__hi0SensitiveRects') || expr.includes('sensitiveRects: rects')) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Maximum acceptable quality overshoot when a caller explicitly specifies `quality`
 * (e.g., requesting `quality: 50` for strict bandwidth limits should bypass a quality-95
 * screencast frame, whereas default `cdpQuality` = 82 reuses a quality-95 stream).
 */
const MAX_EXPLICIT_SCREENCAST_QUALITY_OVERSHOOT = 15;

export interface ScreencastReuseCheckInput {
  cached: ScreencastJpegSnapshot | null | undefined;
  targetId?: string;
  viewport?: { width: number; height: number; dpr: number };
  cdpQuality: number;
  explicitQuality: boolean;
}

/**
 * Verifies every guardrail required to reuse an in-memory live screencast JPEG frame
 * for an uncropped, non-full-page, unredacted viewport JPEG screenshot request.
 */
export function canReuseScreencastJpeg(input: ScreencastReuseCheckInput): boolean {
  const { cached, targetId, viewport, cdpQuality, explicitQuality } = input;
  if (!cached || cached.live !== true) return false;
  if (!Buffer.isBuffer(cached.buffer) || cached.buffer.length === 0) return false;
  if (targetId && cached.targetId !== targetId) return false;

  const capturedAt = typeof cached.capturedAt === 'number' ? cached.capturedAt : 0;
  if (capturedAt <= 0) return false;
  const lastMutatedAt = typeof cached.lastMutatedAt === 'number' ? cached.lastMutatedAt : 0;
  const lastViewportResizeAt =
    typeof cached.lastViewportResizeAt === 'number' ? cached.lastViewportResizeAt : 0;
  if (capturedAt <= lastMutatedAt || capturedAt <= lastViewportResizeAt) return false;

  if (
    !viewport ||
    !(viewport.width > 0) ||
    !(viewport.height > 0) ||
    !(viewport.dpr > 0)
  ) {
    return false;
  }
  if (
    typeof cached.width !== 'number' ||
    typeof cached.height !== 'number' ||
    cached.width <= 0 ||
    cached.height <= 0
  ) {
    return false;
  }
  const expectedWidth = Math.round(viewport.width * viewport.dpr);
  const expectedHeight = Math.round(viewport.height * viewport.dpr);
  if (cached.width !== expectedWidth || cached.height !== expectedHeight) return false;

  if (typeof cached.quality !== 'number' || !Number.isFinite(cached.quality)) return false;
  if (cached.quality < cdpQuality) return false;
  if (explicitQuality && cached.quality - cdpQuality > MAX_EXPLICIT_SCREENCAST_QUALITY_OVERSHOOT) {
    return false;
  }

  return true;
}
