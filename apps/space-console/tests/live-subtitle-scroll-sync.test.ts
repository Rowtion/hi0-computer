import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SubtitleScrollViewport } from '../src/managed-agent/LiveSubtitleOverlay';

(globalThis as { React?: unknown }).React = React;

const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(cssStubLoader, 'utf8').toString('base64')}`);

const consoleRoot = resolve(import.meta.dirname, '..');

test('resolveSubtitleLineHeightPx uses computed pixel lineHeight and falls back to fontSizePx * 1.42', async () => {
  const { resolveSubtitleLineHeightPx } = await import(
    '../src/managed-agent/LiveSubtitleOverlay'
  );

  const fakeLineEl = {} as HTMLElement;

  // Valid computed pixel value
  assert.equal(
    resolveSubtitleLineHeightPx(fakeLineEl, 20, () => ({ lineHeight: '28.4px' })),
    28.4,
  );

  // Non-numeric / "normal" / zero / negative -> falls back to fontSizePx * 1.42
  assert.equal(
    resolveSubtitleLineHeightPx(fakeLineEl, 20, () => ({ lineHeight: 'normal' })),
    20 * 1.42,
  );
  assert.equal(
    resolveSubtitleLineHeightPx(fakeLineEl, 22, () => ({ lineHeight: '0px' })),
    22 * 1.42,
  );
  assert.equal(
    resolveSubtitleLineHeightPx(fakeLineEl, 24, () => ({ lineHeight: '-4px' })),
    24 * 1.42,
  );

  // Null element -> falls back to fontSizePx * 1.42
  assert.equal(resolveSubtitleLineHeightPx(null, 18), 18 * 1.42);
});

test('syncSubtitleViewportScroll snaps to exact 2-line multiples under windowBelow using cached lineHeight', async () => {
  const { syncSubtitleViewportScroll } = await import(
    '../src/managed-agent/LiveSubtitleOverlay'
  );

  const scrollToCalls: ScrollToOptions[] = [];
  const vp: SubtitleScrollViewport = {
    scrollHeight: 145,
    clientHeight: 60, // maxScroll = 85
    scrollTop: 0,
    scrollTo(opts) {
      scrollToCalls.push(opts);
    },
  };
  const maskEvents: boolean[] = [];

  // Cached line height = 28.4 -> Math.round(85 / 28.4) = 3 -> snapped = 85.2 -> clamped to maxScroll (85)
  const target1 = syncSubtitleViewportScroll(vp, {
    windowBelow: true,
    isBrowserMotion: true,
    lineHeightPx: 28.4,
    fontSizePx: 20,
    lastScrollTarget: 0,
    setScrolledTopMask: (v) => maskEvents.push(v),
  });
  assert.equal(target1, 85);
  assert.equal(vp.scrollTop, 85);
  assert.deepEqual(maskEvents, [true]);
  assert.equal(scrollToCalls.length, 0, 'windowBelow must snap scrollTop directly without smooth scrollTo');

  // When maxScroll is slightly above an exact multiple, snap down to the exact line boundary
  const vp2: SubtitleScrollViewport = {
    scrollHeight: 120,
    clientHeight: 60, // maxScroll = 60
    scrollTop: 0,
  };
  // lineHeightPx = 28 -> Math.round(60 / 28) = 2 -> snapped = 56 (< 60)
  const target2 = syncSubtitleViewportScroll(vp2, {
    windowBelow: true,
    isBrowserMotion: true,
    lineHeightPx: 28,
    fontSizePx: 20,
    lastScrollTarget: 0,
    setScrolledTopMask: () => {},
  });
  assert.equal(target2, 56);
  assert.equal(vp2.scrollTop, 56);

  // Invalid cached lineHeight falls back to fontSizePx * 1.42
  const vp3: SubtitleScrollViewport = {
    scrollHeight: 120,
    clientHeight: 60, // maxScroll = 60
    scrollTop: 0,
  };
  const target3 = syncSubtitleViewportScroll(vp3, {
    windowBelow: true,
    isBrowserMotion: true,
    lineHeightPx: NaN,
    fontSizePx: 20, // fallback = 28.4 -> Math.round(60 / 28.4) * 28.4 = 56.8
    lastScrollTarget: 0,
    setScrolledTopMask: () => {},
  });
  assert.ok(Math.abs(target3 - 56.8) < 1e-6);
  assert.ok(Math.abs(vp3.scrollTop - 56.8) < 1e-6);
});

test('syncSubtitleViewportScroll smooth-scrolls on empty desktop, deduplicates <=1px jitter, and resets when maxScroll <= 2', async () => {
  const { syncSubtitleViewportScroll } = await import(
    '../src/managed-agent/LiveSubtitleOverlay'
  );

  const scrollToCalls: ScrollToOptions[] = [];
  const maskEvents: boolean[] = [];
  const vp: SubtitleScrollViewport = {
    scrollHeight: 180,
    clientHeight: 120, // maxScroll = 60
    scrollTop: 0,
    scrollTo(opts) {
      scrollToCalls.push(opts);
      if (typeof opts.top === 'number') {
        vp.scrollTop = opts.top;
      }
    },
  };

  const target1 = syncSubtitleViewportScroll(vp, {
    windowBelow: false,
    isBrowserMotion: true,
    lineHeightPx: 28.4,
    fontSizePx: 20,
    lastScrollTarget: 0,
    setScrolledTopMask: (v) => maskEvents.push(v),
  });
  assert.equal(target1, 60);
  assert.deepEqual(scrollToCalls, [{ top: 60, behavior: 'smooth' }]);
  assert.deepEqual(maskEvents, [true]);

  // Jitter within 1px does not re-issue scrollTo
  const targetJitter = syncSubtitleViewportScroll(
    { ...vp, scrollHeight: 181, clientHeight: 120 },
    {
      windowBelow: false,
      isBrowserMotion: true,
      lineHeightPx: 28.4,
      fontSizePx: 20,
      lastScrollTarget: target1,
      setScrolledTopMask: () => {},
    },
  );
  assert.equal(targetJitter, 60);
  assert.equal(scrollToCalls.length, 1);

  // Reduced motion writes scrollTop directly without smooth scrollTo
  const reducedVp: SubtitleScrollViewport = {
    scrollHeight: 180,
    clientHeight: 120,
    scrollTop: 0,
    scrollTo() {
      assert.fail('reduced motion must not call smooth scrollTo');
    },
  };
  const reducedTarget = syncSubtitleViewportScroll(reducedVp, {
    windowBelow: false,
    isBrowserMotion: false,
    lineHeightPx: 28.4,
    fontSizePx: 20,
    lastScrollTarget: 0,
    setScrolledTopMask: () => {},
  });
  assert.equal(reducedTarget, 60);
  assert.equal(reducedVp.scrollTop, 60);

  // Empty / non-overflowing turn (maxScroll <= 2) resets scrollTop and clears top mask
  const resetMaskEvents: boolean[] = [];
  const shortVp: SubtitleScrollViewport = {
    scrollHeight: 62,
    clientHeight: 60, // maxScroll = 2
    scrollTop: 40,
  };
  const resetTarget = syncSubtitleViewportScroll(shortVp, {
    windowBelow: true,
    isBrowserMotion: true,
    lineHeightPx: 28.4,
    fontSizePx: 20,
    lastScrollTarget: 40,
    setScrolledTopMask: (v) => resetMaskEvents.push(v),
  });
  assert.equal(resetTarget, 0);
  assert.equal(shortVp.scrollTop, 0);
  assert.deepEqual(resetMaskEvents, [false]);
});

test('LiveSubtitleOverlay uses ResizeObserver + lineRef without per-token scroll polling or querySelector', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { DEFAULT_LIVE_SUBTITLE_STYLE } = await import(
    '../src/managed-agent/live-subtitle-style'
  );
  const { LiveSubtitleOverlay } = await import('../src/managed-agent/LiveSubtitleOverlay');

  // Must render cleanly in SSR / environments without ResizeObserver
  assert.equal(typeof (globalThis as { ResizeObserver?: unknown }).ResizeObserver, 'undefined');
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: { ...DEFAULT_LIVE_SUBTITLE_STYLE, visible: true },
        docTheme: 'dark',
        backdropOccluded: true,
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: 'Verifying ResizeObserver scroll synchronization and SSR guard.',
          final: true,
          updatedAt: Date.now(),
        },
      }),
    ),
  );
  assert.match(html, /class="hi0-live-subtitles__line hi0-live-subtitles__line--primary"/);

  const src = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/LiveSubtitleOverlay.tsx'),
    'utf8',
  );

  // Direct lineRef instead of vp.querySelector('.hi0-live-subtitles__line')
  assert.match(src, /const lineRef = useRef<HTMLParagraphElement \| null>\(null\);/);
  assert.match(src, /<p[\s\S]*?ref=\{lineRef\}[\s\S]*?className="hi0-live-subtitles__line/);
  assert.doesNotMatch(src, /querySelector\([^)]*hi0-live-subtitles__line/);

  // ResizeObserver guarded for SSR and observes both lineRef and viewportRef
  assert.match(src, /typeof ResizeObserver !== 'function'/);
  assert.match(src, /new ResizeObserver\(\(\) => \{\s*syncScrollFromDom\(\);\s*\}\)/);
  assert.match(src, /observer\.observe\(lineEl\)/);
  assert.match(src, /observer\.observe\(vp\)/);
  assert.match(src, /observer\.disconnect\(\)/);

  // Per-token variables (displayText, renderVisibleCount) must NOT appear in ResizeObserver or line-height cache effect deps
  const syncEffectsSection = src.slice(src.indexOf('const syncScrollFromDom = useCallback'));
  const resizeEffectMatch = syncEffectsSection.match(
    /new ResizeObserver[\s\S]*?\}, \[([^\]]*)\]\);/,
  );
  assert.ok(resizeEffectMatch, 'ResizeObserver useEffect dependency array must exist');
  assert.doesNotMatch(resizeEffectMatch[1]!, /\bdisplayText\b|\brenderVisibleCount\b/);

  const lineHeightEffectMatch = syncEffectsSection.match(
    /resolveSubtitleLineHeightPx\([\s\S]*?\}, \[([^\]]*)\]\);/,
  );
  assert.ok(lineHeightEffectMatch, 'line-height cache useEffect dependency array must exist');
  assert.doesNotMatch(lineHeightEffectMatch[1]!, /\bdisplayText\b|\brenderVisibleCount\b/);
});

test('live-voice-overlays.css applies contain: layout style on .hi0-live-subtitles without paint or size containment', () => {
  const css = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/live-voice-overlays.css'),
    'utf8',
  );

  const ruleMatch = css.match(/\.hi0-live-subtitles\s*\{([^}]*)\}/);
  assert.ok(ruleMatch, '.hi0-live-subtitles CSS rule must exist');
  const ruleBody = ruleMatch[1]!;

  assert.match(
    ruleBody,
    /\bcontain:\s*layout\s+style\s*;/,
    '.hi0-live-subtitles must declare contain: layout style;',
  );
  assert.doesNotMatch(
    ruleBody,
    /\bcontain:[^;]*\b(paint|size|content|strict)\b/,
    '.hi0-live-subtitles must not use paint, size, content, or strict containment',
  );
});
