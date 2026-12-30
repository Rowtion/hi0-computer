export const TOP_CHROME_INSET_CSS_VAR = '--hi0-top-chrome-bottom-inset';
export const TOP_CHROME_TOAST_GAP_PX = 12;
export const TOP_CHROME_MAX_VIEWPORT_RATIO = 0.4;

export const TOP_CHROME_SELECTORS = [
  '.hi0-handoff-cluster',
  ".hi0-di-anchor[data-needs-you-overlay='true']",
  ".hi0-workspace-strip-host:not([data-receded='true'])",
  ".hi0-workspace-strip-host:not([data-receded='true']) .hi0-workspace-strip",
  ".hi0-workspace-strip-host:not([data-receded='true']) .hi0-workspace-confirm-popover",
] as const;

const COMBINED_TOP_CHROME_SELECTOR = TOP_CHROME_SELECTORS.join(', ');

export interface ChromeRectLike {
  width: number;
  height: number;
  bottom: number;
}

export interface TopChromeInsetResult {
  insetPx: number | null;
  overflowsViewport: boolean;
}

export function computeTopChromeInset(
  rects: ReadonlyArray<ChromeRectLike>,
  viewportHeight: number,
): TopChromeInsetResult {
  let maxBottom = 0;
  for (const rect of rects) {
    if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0) {
      continue;
    }
    if (rect.bottom > maxBottom) {
      maxBottom = rect.bottom;
    }
  }
  if (maxBottom <= 0) {
    return { insetPx: null, overflowsViewport: false };
  }
  const insetPx = Math.ceil(maxBottom + TOP_CHROME_TOAST_GAP_PX);
  const overflowsViewport =
    viewportHeight > 0 && insetPx > Math.floor(viewportHeight * TOP_CHROME_MAX_VIEWPORT_RATIO);
  return { insetPx, overflowsViewport };
}

export interface TopChromeInsetCoordinatorOptions {
  root?: HTMLElement;
  doc?: Document;
  win?: Window;
  onOverflowChange?: (overflows: boolean) => void;
}

export interface TopChromeInsetCoordinator {
  sync: () => void;
  disconnect: () => void;
}

export function createTopChromeInsetCoordinator(
  options: TopChromeInsetCoordinatorOptions = {},
): TopChromeInsetCoordinator {
  const doc = options.doc ?? document;
  const root = options.root ?? doc.documentElement;
  const win = options.win ?? window;
  const onOverflowChange = options.onOverflowChange;

  let lastPublishedPx: number | null = null;
  let lastOverflow = false;
  let observedElements = new Set<Element>();
  let rafId: number | null = null;
  let disconnected = false;

  const publish = () => {
    if (disconnected) return;
    const nodes = Array.from(doc.querySelectorAll(COMBINED_TOP_CHROME_SELECTOR));
    const rects: ChromeRectLike[] = [];
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      rects.push({ width: rect.width, height: rect.height, bottom: rect.bottom });
    }
    const { insetPx, overflowsViewport } = computeTopChromeInset(rects, win.innerHeight);

    if (insetPx !== lastPublishedPx) {
      lastPublishedPx = insetPx;
      if (insetPx === null) {
        root.style.removeProperty(TOP_CHROME_INSET_CSS_VAR);
      } else {
        root.style.setProperty(TOP_CHROME_INSET_CSS_VAR, `${insetPx}px`);
      }
    }

    if (overflowsViewport !== lastOverflow) {
      lastOverflow = overflowsViewport;
      onOverflowChange?.(overflowsViewport);
    }
  };

  const resizeObserver =
    typeof ResizeObserver !== 'undefined' ? new ResizeObserver(publish) : null;

  const syncObservedElements = () => {
    if (disconnected) return;
    const nextElements = new Set<Element>(doc.querySelectorAll(COMBINED_TOP_CHROME_SELECTOR));
    if (resizeObserver) {
      for (const prev of observedElements) {
        if (!nextElements.has(prev)) {
          resizeObserver.unobserve(prev);
        }
      }
      for (const next of nextElements) {
        if (!observedElements.has(next)) {
          resizeObserver.observe(next);
        }
      }
    }
    observedElements = nextElements;
    publish();
  };

  const scheduleSync = () => {
    if (disconnected || rafId !== null) return;
    if (typeof win.requestAnimationFrame === 'function') {
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        syncObservedElements();
      });
    } else {
      syncObservedElements();
    }
  };

  const mutationObserver =
    typeof MutationObserver !== 'undefined' && doc.body
      ? new MutationObserver(scheduleSync)
      : null;

  mutationObserver?.observe(doc.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'data-receded',
      'data-popover-open',
      'data-open',
      'data-needs-you-overlay',
      'data-strip-visible',
      'data-hi0-shell',
    ],
  });

  win.addEventListener('resize', scheduleSync, { passive: true });
  syncObservedElements();

  return {
    sync: syncObservedElements,
    disconnect: () => {
      if (disconnected) return;
      disconnected = true;
      if (rafId !== null && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafId);
        rafId = null;
      }
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      observedElements.clear();
      win.removeEventListener('resize', scheduleSync);
      root.style.removeProperty(TOP_CHROME_INSET_CSS_VAR);
      lastPublishedPx = null;
      if (lastOverflow) {
        lastOverflow = false;
        onOverflowChange?.(false);
      }
    },
  };
}
