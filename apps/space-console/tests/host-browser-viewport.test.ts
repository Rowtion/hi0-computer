import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

// Use node:module `register()` (Node 20.6+ / 22.14+) rather than `registerHooks()` (Node 22.15+).
const cssLoaderSource = `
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
register(`data:text/javascript;base64,${Buffer.from(cssLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function encodeTestFrame(
  width: number,
  height: number,
  seq: number,
  jpegPayload: Uint8Array,
  magic = 0x48,
  format = 0x01,
): ArrayBuffer {
  const buf = new ArrayBuffer(10 + jpegPayload.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, magic);
  view.setUint8(1, format);
  view.setUint16(2, width, false);
  view.setUint16(4, height, false);
  view.setUint32(6, seq, false);
  new Uint8Array(buf, 10).set(jpegPayload);
  return buf;
}

test('decodeHostBrowserFrame decodes valid binary JPEG frames and rejects invalid headers', async () => {
  const {
    decodeHostBrowserFrame,
    HOST_BROWSER_FRAME_FORMAT_JPEG,
    HOST_BROWSER_FRAME_MAGIC,
  } = await import('../src/components/HostBrowserViewport');

  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  const highSeq = 0xf0000042; // > 2^31 unsigned uint32BE
  const buf = encodeTestFrame(1280, 800, highSeq, jpeg);

  const decoded = decodeHostBrowserFrame(buf);
  assert.ok(decoded, 'valid binary frame must decode');
  assert.equal(decoded.magic, HOST_BROWSER_FRAME_MAGIC);
  assert.equal(decoded.format, HOST_BROWSER_FRAME_FORMAT_JPEG);
  assert.equal(decoded.width, 1280);
  assert.equal(decoded.height, 800);
  assert.equal(decoded.seq, highSeq);
  assert.deepEqual(Array.from(decoded.jpegBytes), Array.from(jpeg));

  // Uint8Array slice with non-zero byteOffset
  const padded = new Uint8Array(buf.byteLength + 4);
  padded.set(new Uint8Array(buf), 4);
  const sliced = decodeHostBrowserFrame(padded.subarray(4));
  assert.ok(sliced);
  assert.equal(sliced.width, 1280);
  assert.equal(sliced.height, 800);
  assert.equal(sliced.seq, highSeq);
  assert.deepEqual(Array.from(sliced.jpegBytes), Array.from(jpeg));

  // Invalid inputs
  assert.equal(decodeHostBrowserFrame(new ArrayBuffer(0)), null);
  assert.equal(decodeHostBrowserFrame(new ArrayBuffer(10)), null, 'header without JPEG bytes must fail');
  assert.equal(decodeHostBrowserFrame(encodeTestFrame(1280, 800, 1, jpeg, 0x47, 0x01)), null, 'bad magic');
  assert.equal(decodeHostBrowserFrame(encodeTestFrame(1280, 800, 1, jpeg, 0x48, 0x02)), null, 'bad format');
  assert.equal(decodeHostBrowserFrame(encodeTestFrame(0, 800, 1, jpeg)), null, 'zero width');
  assert.equal(decodeHostBrowserFrame(encodeTestFrame(1280, 0, 1, jpeg)), null, 'zero height');
});

test('clampBrowserViewportSize ignores transient < 100px measurements and clamps valid bounds', async () => {
  const { clampBrowserViewportSize } = await import('../src/components/HostBrowserViewport');

  assert.equal(clampBrowserViewportSize(0, 0), null);
  assert.equal(clampBrowserViewportSize(99, 600), null);
  assert.equal(clampBrowserViewportSize(800, 99), null);
  assert.equal(clampBrowserViewportSize(-50, 500), null);
  assert.equal(clampBrowserViewportSize(Number.NaN, 800), null);
  assert.equal(clampBrowserViewportSize(1280, Number.POSITIVE_INFINITY), null);

  assert.deepEqual(clampBrowserViewportSize(100, 100), { width: 280, height: 200 });
  assert.deepEqual(clampBrowserViewportSize(200, 180), { width: 280, height: 200 });
  assert.deepEqual(clampBrowserViewportSize(652.4, 784.6), { width: 652, height: 785 });
  assert.deepEqual(clampBrowserViewportSize(1280, 800), { width: 1280, height: 800 });
  assert.deepEqual(clampBrowserViewportSize(5000, 3000), { width: 3840, height: 2160 });
});

test('computeContainedRect and mapClientPointToViewport map coordinates accurately across desktop and narrow panes', async () => {
  const { computeContainedRect, mapClientPointToViewport } = await import(
    '../src/components/HostBrowserViewport'
  );

  // 1:1 exact match
  assert.deepEqual(computeContainedRect(1280, 800, 1280, 800), {
    left: 0,
    top: 0,
    width: 1280,
    height: 800,
    scale: 1,
  });

  // Narrow Antigravity side-pane containing a 1280x800 viewport
  const narrow = computeContainedRect(640, 760, 1280, 800);
  assert.equal(narrow.width, 640);
  assert.equal(narrow.height, 400);
  assert.equal(narrow.left, 0);
  assert.equal(narrow.top, 180);
  assert.equal(narrow.scale, 0.5);

  // Center click inside offset scaled canvas maps to exact center of CSS viewport
  const rect = { left: 40, top: 200, width: 640, height: 400 };
  const viewport = { width: 1280, height: 800 };
  assert.deepEqual(mapClientPointToViewport(40 + 320, 200 + 200, rect, viewport), {
    x: 640,
    y: 400,
  });
  assert.deepEqual(mapClientPointToViewport(40, 200, rect, viewport), { x: 0, y: 0 });
  assert.deepEqual(mapClientPointToViewport(40 + 640, 200 + 400, rect, viewport), {
    x: 1280,
    y: 800,
  });

  // Out-of-bounds drag coordinates clamp cleanly
  assert.deepEqual(mapClientPointToViewport(-50, 9999, rect, viewport), { x: 0, y: 800 });
  assert.deepEqual(mapClientPointToViewport(5000, -10, rect, viewport), { x: 1280, y: 0 });

  // Degenerate zero rect does not produce NaN
  assert.deepEqual(mapClientPointToViewport(100, 100, { left: 0, top: 0, width: 0, height: 0 }, viewport), {
    x: 0,
    y: 0,
  });
});

test('computeCdpModifiers, mouse buttons, key payload builder, backoff, and WS URL helper follow frozen contract', async () => {
  const {
    buildHostBrowserKeyMessage,
    buildHostBrowserWsUrl,
    computeCdpModifiers,
    computeReconnectDelayMs,
    mapMouseButton,
    mapMouseButtonsMask,
  } = await import('../src/components/HostBrowserViewport');

  // CDP modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8
  assert.equal(computeCdpModifiers({}), 0);
  assert.equal(computeCdpModifiers({ altKey: true }), 1);
  assert.equal(computeCdpModifiers({ ctrlKey: true }), 2);
  assert.equal(computeCdpModifiers({ metaKey: true }), 4);
  assert.equal(computeCdpModifiers({ shiftKey: true }), 8);
  assert.equal(
    computeCdpModifiers({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true }),
    15,
  );

  assert.equal(mapMouseButton(0), 'left');
  assert.equal(mapMouseButton(1), 'middle');
  assert.equal(mapMouseButton(2), 'right');
  assert.equal(mapMouseButton(4), undefined);
  assert.equal(mapMouseButtonsMask(1), 'left');
  assert.equal(mapMouseButtonsMask(2), 'right');
  assert.equal(mapMouseButtonsMask(4), 'middle');
  assert.equal(mapMouseButtonsMask(0), undefined);

  assert.deepEqual(
    buildHostBrowserKeyMessage('keyDown', { key: 'a', code: 'KeyA' }),
    {
      type: 'key',
      eventType: 'keyDown',
      key: 'a',
      code: 'KeyA',
      text: 'a',
      windowsVirtualKeyCode: 65,
      modifiers: 0,
    },
  );
  assert.deepEqual(
    buildHostBrowserKeyMessage('keyDown', { key: 'Enter', code: 'Enter' }),
    {
      type: 'key',
      eventType: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      text: '\r',
      windowsVirtualKeyCode: 13,
      modifiers: 0,
    },
  );
  assert.deepEqual(
    buildHostBrowserKeyMessage('keyDown', { key: 'c', code: 'KeyC', ctrlKey: true }),
    {
      type: 'key',
      eventType: 'keyDown',
      key: 'c',
      code: 'KeyC',
      windowsVirtualKeyCode: 67,
      modifiers: 2,
    },
  );
  assert.deepEqual(
    buildHostBrowserKeyMessage('keyUp', { key: 'a', code: 'KeyA', shiftKey: true }),
    {
      type: 'key',
      eventType: 'keyUp',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      modifiers: 8,
    },
  );

  // Exponential backoff capped at 5000ms
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((a) => computeReconnectDelayMs(a)),
    [400, 800, 1600, 3200, 5000, 5000],
  );

  assert.equal(
    buildHostBrowserWsUrl('http:', '127.0.0.1:19876', 'local-console'),
    'ws://127.0.0.1:19876/ws/host-browser?clientId=local-console',
  );
  assert.equal(
    buildHostBrowserWsUrl('https:', 'demo.hi0.app', 'mcp-console'),
    'wss://demo.hi0.app/ws/host-browser?clientId=mcp-console',
  );
});

test('reconcileHostBrowserTabs, synthetic WindowEntry, and AgentPointerOverlay highlight resolution work cleanly', async () => {
  const {
    createHostBrowserWindowEntry,
    reconcileHostBrowserTabs,
    resolveHostBrowserPointerHighlight,
  } = await import('../src/components/HostBrowserViewport');
  const { findMatchingWindows } = await import('../src/app-catalog');

  const tabs = [
    { id: 't1', appId: 'chromium', title: 'Example', url: 'https://example.com' },
    { id: 't2', appId: 'chromium', title: 'Docs', url: 'https://docs.example.com' },
  ];
  const closingIds = new Set<string>(['t1']);
  const first = reconcileHostBrowserTabs(tabs, closingIds, 't1', 't2', null, false);
  assert.deepEqual(
    first.tabs.map((t) => t.id),
    ['t2'],
  );
  assert.equal(first.activeTabId, 't2');
  assert.equal(closingIds.has('t1'), true, 'still-present closing tab stays suppressed');

  // Once server removes t1, closingIds cleans it up
  const second = reconcileHostBrowserTabs([tabs[1]], closingIds, 't2', 't2', 't2', false);
  assert.equal(closingIds.has('t1'), false);
  assert.equal(second.activeTabId, 't2');

  // Synthetic WindowEntry matches Dock chromium entry and delegates lifecycle callbacks
  const calls: string[] = [];
  const winEntry = createHostBrowserWindowEntry({
    key: '__hi0_browser__',
    title: 'Example',
    focused: true,
    maximized: false,
    minimized: false,
    onRestore: () => calls.push('restore'),
    onMinimize: () => calls.push('minimize'),
    onClose: () => calls.push('close'),
    onSetMaximized: (m) => calls.push(`max:${m}`),
  });
  assert.equal(findMatchingWindows([winEntry], 'chromium').length, 1);
  winEntry.raise();
  winEntry.minimize();
  winEntry.setVisible(true);
  winEntry.setVisible(false);
  winEntry.setMaximized(true);
  winEntry.close();
  assert.deepEqual(calls, ['restore', 'minimize', 'restore', 'minimize', 'max:true', 'close']);

  // Agent cursor overlay resolution in host-cdp mode
  const cursorHighlight = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: true,
    browserVisible: true,
    isAgentControl: true,
    actionHighlight: null,
    targetsNonBrowserWayland: false,
    hostBrowserCursor: { type: 'cursor', x: 320, y: 240, action: 'click', ts: 12345 },
    agentLabel: 'Claude',
    agentColor: '#3888f0',
  });
  assert.ok(cursorHighlight);
  assert.equal(cursorHighlight.kind, 'click');
  assert.deepEqual(cursorHighlight.to, { x: 320, y: 240 });
  assert.equal(cursorHighlight.userDisplayName, 'Claude');

  // Must not hijack non-browser Wayland Linux app highlight
  const waylandHighlight = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: true,
    browserVisible: true,
    isAgentControl: true,
    actionHighlight: {
      x: 10,
      y: 20,
      width: 100,
      height: 40,
      space: 'viewport_logical',
      windowKey: 'wayland-inkscape-1',
    },
    targetsNonBrowserWayland: true,
    hostBrowserCursor: null,
  });
  assert.equal(waylandHighlight, null);
});

test('HostBrowserViewport and Hi0BrowserWindow render cleanly with interactive/read-only gating and Cloud & Abyss matte compliance', async () => {
  const { HostBrowserViewport } = await import('../src/components/HostBrowserViewport');
  const { Hi0BrowserWindow } = await import('../src/components/Hi0BrowserWindow');

  const interactiveHtml = renderToStaticMarkup(
    React.createElement(HostBrowserViewport, { interactive: true }),
  );
  assert.match(interactiveHtml, /class="hi0-host-browser-canvas"/);
  assert.match(interactiveHtml, /tabindex="0"/i);
  assert.match(interactiveHtml, /data-interactive="true"/);

  const readOnlyHtml = renderToStaticMarkup(
    React.createElement(HostBrowserViewport, { interactive: false }),
  );
  assert.match(readOnlyHtml, /tabindex="-1"/i);
  assert.match(readOnlyHtml, /data-interactive="false"/);

  const browserWinHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      tabs: [
        {
          id: 'tab-1',
          appId: 'chromium',
          title: '',
          url: 'about:blank',
          canGoBack: false,
          canGoForward: false,
        },
      ],
      activeTabId: 'tab-1',
      rect: { x: 40, y: 72, width: 960, height: 640 },
      maximized: false,
      pinned: false,
      focused: true,
      zIndex: 120,
      viewportRef: { current: null },
      viewportSlot: React.createElement(HostBrowserViewport, { interactive: true }),
      onFocus: () => undefined,
      onRectChange: () => undefined,
      onToggleMaximize: () => undefined,
      onMinimize: () => undefined,
      onCloseAll: () => undefined,
      onOpenCapsule: () => undefined,
      onSelectTab: () => undefined,
      onNewTab: () => undefined,
      onCloseTab: () => undefined,
      onNavigate: () => undefined,
      onHistory: () => undefined,
      onViewportResize: () => undefined,
    }),
  );
  assert.match(browserWinHtml, /class="hi0-host-browser-viewport"/);
  assert.doesNotMatch(browserWinHtml, /about:blank/, 'blank host tab should show localized New Tab instead of raw about:blank');

  // Verify DESIGN.md Cloud & Abyss v2.2 matte compliance (no glass blur, no Sparkles, no #000000 planes)
  const vpSrc = readFileSync(resolve(consoleRoot, 'src/components/HostBrowserViewport.tsx'), 'utf8');
  const cssSrc = readFileSync(resolve(consoleRoot, 'src/components/hi0-browser.css'), 'utf8');
  assert.doesNotMatch(vpSrc, /Sparkles|\u2728|backdrop-filter|#000000/i);
  assert.doesNotMatch(cssSrc, /backdrop-filter\s*:\s*[^;]*blur\s*\(|#000000/i);
});

test('shouldHideWaylandStatusPill suppresses Wayland reconnecting pill only when host browser is live with zero Wayland apps', async () => {
  const { shouldHideWaylandStatusPill } = await import('../src/components/HostBrowserViewport');

  assert.equal(
    shouldHideWaylandStatusPill({
      isHostBrowserMode: true,
      browserVisible: true,
      hostBrowserConnected: true,
      hasOpenWaylandSurfaces: false,
    }),
    true,
  );
  assert.equal(
    shouldHideWaylandStatusPill({
      isHostBrowserMode: true,
      browserVisible: true,
      hostBrowserConnected: true,
      hasOpenWaylandSurfaces: true,
    }),
    false,
  );
  assert.equal(
    shouldHideWaylandStatusPill({
      isHostBrowserMode: true,
      browserVisible: true,
      hostBrowserConnected: false,
      hasOpenWaylandSurfaces: false,
    }),
    false,
  );
  assert.equal(
    shouldHideWaylandStatusPill({
      isHostBrowserMode: true,
      browserVisible: false,
      hostBrowserConnected: true,
      hasOpenWaylandSurfaces: false,
    }),
    false,
  );
  assert.equal(
    shouldHideWaylandStatusPill({
      isHostBrowserMode: false,
      browserVisible: true,
      hostBrowserConnected: true,
      hasOpenWaylandSurfaces: false,
    }),
    false,
  );
});

test('hidden background tabs sleep /ws/host-browser and /ws/display streams cleanly', async () => {
  const { HOST_BROWSER_HIDDEN_SLEEP_MS, shouldSleepHostBrowserStream } = await import(
    '../src/components/HostBrowserViewport'
  );
  assert.equal(HOST_BROWSER_HIDDEN_SLEEP_MS, 2000);
  assert.equal(shouldSleepHostBrowserStream('hidden'), true);
  assert.equal(shouldSleepHostBrowserStream('visible'), false);
  assert.equal(shouldSleepHostBrowserStream('prerender'), false);
});
