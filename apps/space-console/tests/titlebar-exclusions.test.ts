import assert from 'node:assert/strict';
import test from 'node:test';
import { collectTitlebarExclusionRects } from '../src/lib/titlebar-exclusions';

interface FakeRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface FakeElement {
  classes: Set<string>;
  rect: FakeRect;
  style?: Partial<CSSStyleDeclaration>;
  matches: Set<string>;
  classList: { contains: (cls: string) => boolean };
  getBoundingClientRect: () => DOMRect;
}

function makeFakeEl(opts: {
  classes?: string[];
  left: number;
  top: number;
  width: number;
  height: number;
  selectors: string[];
  style?: Partial<CSSStyleDeclaration>;
}): FakeElement {
  const classes = new Set(opts.classes ?? []);
  const rect: FakeRect = {
    left: opts.left,
    top: opts.top,
    right: opts.left + opts.width,
    bottom: opts.top + opts.height,
    width: opts.width,
    height: opts.height,
  };
  return {
    classes,
    rect,
    style: opts.style,
    matches: new Set(opts.selectors),
    classList: { contains: (cls: string) => classes.has(cls) },
    getBoundingClientRect: () => rect as DOMRect,
  };
}

function makeFakeDoc(opts: {
  width: number;
  height: number;
  elements: FakeElement[];
  activeElement?: FakeElement | null;
}): Document {
  const defaultStyle: Partial<CSSStyleDeclaration> = {
    display: 'block',
    visibility: 'visible',
    pointerEvents: 'auto',
    opacity: '1',
  };
  return {
    activeElement: opts.activeElement ?? null,
    documentElement: { clientWidth: opts.width, clientHeight: opts.height },
    defaultView: {
      innerWidth: opts.width,
      innerHeight: opts.height,
      getComputedStyle: (el: FakeElement) => ({ ...defaultStyle, ...(el.style ?? {}) }),
    },
    querySelectorAll: (selector: string) => {
      const tokens = selector.split(',').map((s) => s.trim());
      return opts.elements.filter((el) => tokens.some((tok) => el.matches.has(tok)));
    },
  } as unknown as Document;
}

test('collectTitlebarExclusionRects captures top-strip onboarding actions, popovers, and ignores drag strips & below-strip controls', () => {
  const dragStrip = makeFakeEl({
    classes: ['hi0-shell-drag-strip'],
    left: 0,
    top: 0,
    width: 1200,
    height: 36,
    selectors: ['button'],
  });
  const topActions = makeFakeEl({
    classes: ['hi0-os-ob__top-actions'],
    left: 960.4,
    top: 8.2,
    width: 180.3,
    height: 32,
    selectors: ['.hi0-os-ob__top-actions'],
  });
  const langButtonInsideTopActions = makeFakeEl({
    classes: ['hi0-os-ob__lang-btn'],
    left: 970,
    top: 10,
    width: 110,
    height: 24,
    selectors: ['button'],
  });
  const openPopover = makeFakeEl({
    left: 420,
    top: 24,
    width: 220,
    height: 180,
    selectors: ['[role="listbox"]'],
  });
  const fullscreenOverlay = makeFakeEl({
    left: 0,
    top: 0,
    width: 1200,
    height: 800,
    selectors: ['[role="dialog"]'],
  });
  const belowStripButton = makeFakeEl({
    left: 100,
    top: 40,
    width: 120,
    height: 32,
    selectors: ['button'],
  });
  const hiddenButton = makeFakeEl({
    left: 200,
    top: 4,
    width: 100,
    height: 28,
    selectors: ['button'],
    style: { pointerEvents: 'none' },
  });

  const doc = makeFakeDoc({
    width: 1200,
    height: 800,
    elements: [
      dragStrip,
      topActions,
      langButtonInsideTopActions,
      openPopover,
      fullscreenOverlay,
      belowStripButton,
      hiddenButton,
    ],
  });

  const rects = collectTitlebarExclusionRects(doc, 36);
  // 1. Open popover clamped to y in [24, 36] -> height 12
  // 2. Onboarding top actions clamped to [960, 8] -> [1141, 36] (subsumes inner langButton)
  // 3. Fullscreen overlay, drag strip, below-strip button, and pointer-events:none button are excluded
  assert.deepEqual(rects, [
    { x: 420, y: 24, width: 220, height: 12 },
    { x: 960, y: 8, width: 181, height: 28 },
  ]);
});

test('collectTitlebarExclusionRects ignores visually hidden unfocused .hi0-shell-zoom-btn and includes it when focused', () => {
  const unfocusedZoomBtn = makeFakeEl({
    classes: ['hi0-shell-zoom-btn'],
    left: 600,
    top: 6,
    width: 1,
    height: 1,
    selectors: ['button'],
  });

  const docUnfocused = makeFakeDoc({
    width: 1200,
    height: 800,
    elements: [unfocusedZoomBtn],
    activeElement: null,
  });
  assert.deepEqual(collectTitlebarExclusionRects(docUnfocused, 36), []);

  const focusedZoomBtn = makeFakeEl({
    classes: ['hi0-shell-zoom-btn'],
    left: 540,
    top: 6,
    width: 120,
    height: 24,
    selectors: ['button'],
  });
  const docFocused = makeFakeDoc({
    width: 1200,
    height: 800,
    elements: [focusedZoomBtn],
    activeElement: focusedZoomBtn,
  });
  assert.deepEqual(collectTitlebarExclusionRects(docFocused, 36), [
    { x: 540, y: 6, width: 120, height: 24 },
  ]);
});
