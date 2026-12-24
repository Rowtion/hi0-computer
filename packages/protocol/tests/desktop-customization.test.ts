import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_LIVE_SUBTITLE_STYLE,
  DEFAULT_ORB_STYLE,
  DEFAULT_SUBTITLE_FONT_SIZE_PX,
  MAX_CUSTOM_HTML_CHARS,
  MAX_SUBTITLE_FONT_SIZE_PX,
  MIN_SUBTITLE_FONT_SIZE_PX,
  ORB_EYE_STYLES,
  ORB_PRESET_DEFINITIONS,
  ORB_SILHOUETTES,
  SUBTITLE_FONT_STEP_PX,
  applySubtitleStylePatch,
  clampSubtitleFontSizePx,
  normalizeOrbSilhouette,
  normalizeSubtitleColor,
  normalizeSubtitlePlacement,
  normalizeSubtitleStylePatch,
  sanitizeCustomWidgetHtml,
  type DesktopWidgetItem,
} from '../src/index.ts';

test('subtitle style constants and normalizers enforce bounds, colors, placements, and patches', () => {
  assert.equal(DEFAULT_LIVE_SUBTITLE_STYLE.visible, true);
  assert.equal(DEFAULT_LIVE_SUBTITLE_STYLE.fontSizePx, DEFAULT_SUBTITLE_FONT_SIZE_PX);
  assert.equal(DEFAULT_LIVE_SUBTITLE_STYLE.color, 'auto');
  assert.equal(DEFAULT_LIVE_SUBTITLE_STYLE.placement, 'top');

  assert.equal(clampSubtitleFontSizePx(Number.NaN), DEFAULT_SUBTITLE_FONT_SIZE_PX);
  assert.equal(clampSubtitleFontSizePx(4), MIN_SUBTITLE_FONT_SIZE_PX);
  assert.equal(clampSubtitleFontSizePx(999), MAX_SUBTITLE_FONT_SIZE_PX);

  assert.equal(normalizeSubtitleColor('红色'), '#EF4444');
  assert.equal(normalizeSubtitleColor('亮红色'), '#EF4444');
  assert.equal(normalizeSubtitleColor('#0f8'), '#00FF88');
  assert.equal(normalizeSubtitleColor('invalid-color'), undefined);

  assert.equal(normalizeSubtitlePlacement('底部'), 'bottom');
  assert.equal(normalizeSubtitlePlacement('TOP'), 'top');
  assert.equal(normalizeSubtitlePlacement('middle'), undefined);

  const patch = normalizeSubtitleStylePatch({
    sizeAction: '放大',
    color: '红色',
    placement: '下面',
  });
  assert.deepEqual(patch, {
    sizeAction: 'increase',
    color: '#EF4444',
    placement: 'bottom',
  });

  const next = applySubtitleStylePatch(DEFAULT_LIVE_SUBTITLE_STYLE, patch!);
  assert.equal(next.fontSizePx, DEFAULT_SUBTITLE_FONT_SIZE_PX + SUBTITLE_FONT_STEP_PX);
  assert.equal(next.color, '#EF4444');
  assert.equal(next.placement, 'bottom');
  assert.equal(next.visible, true);

  assert.equal(normalizeSubtitleStylePatch(null), null);
  assert.equal(normalizeSubtitleStylePatch([]), null);
  assert.equal(normalizeSubtitleStylePatch({}), null);
});

test('orb presets, silhouette normalization, generic widget items, and HTML sanitizer invariants hold', () => {
  assert.equal(DEFAULT_ORB_STYLE.preset, 'ink');
  assert.equal(DEFAULT_ORB_STYLE.silhouette, 'sphere');
  assert.equal(DEFAULT_ORB_STYLE.eyeStyle, 'capsule');
  assert.equal(ORB_EYE_STYLES.length, 6);
  assert.deepEqual([...ORB_SILHOUETTES], ['sphere', 'nebula']);
  assert.equal(ORB_PRESET_DEFINITIONS.length, 8);

  assert.equal(normalizeOrbSilhouette('sphere'), 'sphere');
  assert.equal(normalizeOrbSilhouette('nebula'), 'nebula');
  assert.equal(normalizeOrbSilhouette('spirit'), 'sphere');
  assert.equal(normalizeOrbSilhouette(' SPIRIT '), 'sphere');
  assert.equal(normalizeOrbSilhouette('unknown'), undefined);
  assert.equal(normalizeOrbSilhouette(null), undefined);

  const widget: DesktopWidgetItem<{ version: number }> = {
    id: 'test-widget',
    kind: 'intelligent-ui',
    slot: 'top-right',
    tone: 'auto',
    ui: { version: 1 },
    updatedAt: 1,
  };
  assert.equal(widget.ui?.version, 1);

  assert.equal(MAX_CUSTOM_HTML_CHARS, 24_000);
  const oversized = 'a'.repeat(MAX_CUSTOM_HTML_CHARS + 50);
  assert.equal(sanitizeCustomWidgetHtml(oversized).length, MAX_CUSTOM_HTML_CHARS);

  const malicious = [
    '<div onclick="alert(1)">ok<script>evil()</script></div>',
    '<a href="javascript:alert(1)">link</a>',
    '</style></head><meta http-equiv="refresh" content="0;url=https://evil.tld">',
    '<img src="https://evil.tld/p.png"><img src="data:image/png;base64,AAAA">',
    '<style>@import "https://evil.tld/a.css"; .x{background:url(//evil.tld/b)}</style>',
  ].join('');
  const cleaned = sanitizeCustomWidgetHtml(malicious);
  assert.doesNotMatch(
    cleaned,
    /<script|onclick|javascript:|evil\.tld|<meta\b|<\/style|<\/head|@import/i,
  );
  assert.match(cleaned, /data:image\/png;base64,AAAA/);
});
