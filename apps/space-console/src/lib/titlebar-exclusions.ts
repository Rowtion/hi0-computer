import { useEffect } from 'react';
import type { TitlebarExclusionRect } from '../settings/space-types';

const TITLEBAR_DRAG_STRIP_HEIGHT = 36;
const MAX_EXCLUSION_RECTS = 64;

/**
 * Interactive controls and top-bar containers that must remain clickable when
 * they overlap the native 36px OS titlebar drag strip.
 */
const INTERACTIVE_TOPBAR_SELECTOR = [
  '.hi0-os-ob__top-actions',
  '.hi0-os-ob__lang-wrap',
  '.hi0-shell-win-controls',
  '.hi0-ql-close',
  '[data-hi0-titlebar-no-drag]',
  'button',
  'a[href]',
  'input',
  'select',
  'textarea',
  '[role="button"]',
  '[role="combobox"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * Floating surfaces (modals, popovers, dropdown menus) that must not have
 * clicks intercepted when they extend into the top 36px titlebar strip.
 * Full-viewport containers (e.g. fullscreen dialogs) are skipped here so their
 * empty top strip stays draggable while their interactive children above are
 * still excluded.
 */
const FLOATING_SURFACE_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-radix-popper-content-wrapper]',
].join(', ');

function isVisibleInteractiveElement(el: Element, rect: DOMRect, doc: Document): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  // Ignore sr-only / visually hidden 1x1 elements (such as unfocused .hi0-shell-zoom-btn)
  if (rect.width <= 1 && rect.height <= 1) return false;
  if (el.classList.contains('hi0-shell-zoom-btn') && doc.activeElement !== el) {
    return false;
  }
  const win = doc.defaultView;
  if (win && typeof win.getComputedStyle === 'function') {
    const style = win.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.pointerEvents === 'none' ||
      Number(style.opacity) === 0
    ) {
      return false;
    }
  }
  return true;
}

function clampRectToStrip(
  rect: DOMRect,
  viewportWidth: number,
  stripHeight: number,
): TitlebarExclusionRect | null {
  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(Math.ceil(viewportWidth), Math.ceil(rect.right));
  const bottom = Math.min(stripHeight, Math.ceil(rect.bottom));
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return null;
  return { x: left, y: top, width, height };
}

function containsRect(outer: TitlebarExclusionRect, inner: TitlebarExclusionRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

function deduplicateRects(rects: TitlebarExclusionRect[]): TitlebarExclusionRect[] {
  // Sort larger area first so contained child rects are dropped in favor of their container rect.
  const sorted = [...rects].sort(
    (a, b) => b.width * b.height - a.width * a.height || a.x - b.x || a.y - b.y,
  );
  const kept: TitlebarExclusionRect[] = [];
  for (const candidate of sorted) {
    if (kept.some((existing) => containsRect(existing, candidate))) {
      continue;
    }
    kept.push(candidate);
    if (kept.length >= MAX_EXCLUSION_RECTS) break;
  }
  kept.sort((a, b) => a.x - b.x || a.y - b.y || a.width - b.width || a.height - b.height);
  return kept;
}

export function collectTitlebarExclusionRects(
  doc: Document,
  stripHeight: number = TITLEBAR_DRAG_STRIP_HEIGHT,
): TitlebarExclusionRect[] {
  const win = doc.defaultView;
  const viewportWidth = win?.innerWidth ?? doc.documentElement?.clientWidth ?? 0;
  const viewportHeight = win?.innerHeight ?? doc.documentElement?.clientHeight ?? 0;
  if (viewportWidth <= 0 || stripHeight <= 0) return [];

  const collected: TitlebarExclusionRect[] = [];
  const seen = new Set<Element>();

  const considerElement = (el: Element, skipIfFullViewport: boolean) => {
    if (seen.has(el)) return;
    seen.add(el);
    if (
      el.classList.contains('hi0-shell-drag-strip') ||
      el.classList.contains('hi0-overlay-drag-strip') ||
      el.classList.contains('hi0-os-ob__drag-strip')
    ) {
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.top >= stripHeight || rect.bottom <= 0 || rect.right <= 0 || rect.left >= viewportWidth) {
      return;
    }
    if (
      skipIfFullViewport &&
      viewportHeight > 0 &&
      rect.width >= viewportWidth - 2 &&
      rect.height >= viewportHeight - 2
    ) {
      return;
    }
    if (!isVisibleInteractiveElement(el, rect, doc)) {
      return;
    }
    const clamped = clampRectToStrip(rect, viewportWidth, stripHeight);
    if (clamped) {
      collected.push(clamped);
    }
  };

  for (const el of doc.querySelectorAll(INTERACTIVE_TOPBAR_SELECTOR)) {
    considerElement(el, false);
  }
  for (const el of doc.querySelectorAll(FLOATING_SURFACE_SELECTOR)) {
    considerElement(el, true);
  }

  return deduplicateRects(collected);
}

function areExclusionRectsEqual(
  a: readonly TitlebarExclusionRect[],
  b: readonly TitlebarExclusionRect[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i];
    const rb = b[i];
    if (
      ra.x !== rb.x ||
      ra.y !== rb.y ||
      ra.width !== rb.width ||
      ra.height !== rb.height
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Observes DOM/layout/viewport/focus changes and synchronizes interactive
 * exclusion rectangles overlapping the top 36px native titlebar drag strip
 * to the macOS/Windows desktop shell.
 */
export function useNativeTitlebarExclusions(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const setExclusions = window.hi0Native?.setTitlebarExclusionRects;
    if (typeof setExclusions !== 'function') return;

    let lastRects: TitlebarExclusionRect[] | null = null;
    let rafId: number | null = null;

    const flush = () => {
      rafId = null;
      const next = collectTitlebarExclusionRects(document, TITLEBAR_DRAG_STRIP_HEIGHT);
      if (lastRects && areExclusionRectsEqual(lastRects, next)) {
        return;
      }
      lastRects = next;
      setExclusions(next);
    };

    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(flush);
    };

    flush();

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            schedule();
          })
        : null;
    if (resizeObserver && document.documentElement) {
      resizeObserver.observe(document.documentElement);
    }

    const mutationObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            schedule();
          })
        : null;
    if (mutationObserver && document.body) {
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'data-state', 'hidden', 'aria-hidden', 'data-hi0-fullscreen'],
      });
    }

    window.addEventListener('resize', schedule);
    document.addEventListener('focusin', schedule, true);
    document.addEventListener('focusout', schedule, true);
    document.addEventListener('transitionend', schedule, true);
    document.addEventListener('animationend', schedule, true);

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener('resize', schedule);
      document.removeEventListener('focusin', schedule, true);
      document.removeEventListener('focusout', schedule, true);
      document.removeEventListener('transitionend', schedule, true);
      document.removeEventListener('animationend', schedule, true);
      setExclusions([]);
    };
  }, []);
}
