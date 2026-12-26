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
  assert.equal(
    buildHostBrowserWsUrl('http:', '127.0.0.1:19876', 'local-console', { stateOnly: true }),
    'ws://127.0.0.1:19876/ws/host-browser?clientId=local-console&stateOnly=1',
  );
  assert.equal(
    buildHostBrowserWsUrl('http:', '127.0.0.1:19876', undefined, { stateOnly: true }),
    'ws://127.0.0.1:19876/ws/host-browser?stateOnly=1',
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
      focused: true,
      zIndex: 120,
      viewportRef: { current: null },
      viewportSlot: React.createElement(HostBrowserViewport, { interactive: true }),
      onFocus: () => undefined,
      onRectChange: () => undefined,
      onToggleMaximize: () => undefined,
      onMinimize: () => undefined,
      onCloseAll: () => undefined,
      onSelectTab: () => undefined,
      onNewTab: () => undefined,
      onCloseTab: () => undefined,
      onNavigate: () => undefined,
      onHistory: () => undefined,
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

test('isWaylandSystemWaking only reports waking during active container boot/download phases, never when idle or parked', async () => {
  const { isWaylandSystemWaking } = await import('../src/stores/hub-status-store');

  assert.equal(
    isWaylandSystemWaking({
      statusLoaded: false,
      vmRunning: false,
      waylandReady: false,
      bootstrapPhase: null,
    }),
    false,
  );
  assert.equal(
    isWaylandSystemWaking({
      statusLoaded: true,
      vmRunning: false,
      waylandReady: false,
      bootstrapPhase: null,
    }),
    false,
  );
  assert.equal(
    isWaylandSystemWaking({
      statusLoaded: true,
      vmRunning: false,
      waylandReady: false,
      bootstrapPhase: 'idle',
    }),
    false,
  );
  for (const phase of [
    'checking',
    'starting_engine',
    'downloading',
    'verifying',
    'importing',
    'starting_vm',
  ]) {
    assert.equal(
      isWaylandSystemWaking({
        statusLoaded: true,
        vmRunning: false,
        waylandReady: false,
        bootstrapPhase: phase,
      }),
      true,
      `expected phase=${phase} to report waking`,
    );
  }
  assert.equal(
    isWaylandSystemWaking({
      statusLoaded: true,
      vmRunning: true,
      waylandReady: false,
      bootstrapPhase: 'idle',
    }),
    true,
  );
  assert.equal(
    isWaylandSystemWaking({
      statusLoaded: true,
      vmRunning: true,
      waylandReady: true,
      bootstrapPhase: 'ready',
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

test('shouldSendHostBrowserResize blocks narrow MCP side-pane and read-only resizes (< 1024px)', async () => {
  const {
    MIN_UNATTENDED_BROWSER_RESIZE_WIDTH,
    shouldSendHostBrowserResize,
  } = await import('../src/components/HostBrowserViewport');

  assert.equal(MIN_UNATTENDED_BROWSER_RESIZE_WIDTH, 1024);

  // Narrow ~360px Antigravity MCP side pane must never crush the shared Host GPU Browser
  assert.equal(
    shouldSendHostBrowserResize({ width: 332, interactive: false, clientId: 'mcp-console' }),
    false,
  );
  assert.equal(
    shouldSendHostBrowserResize({ width: 332, interactive: true, clientId: 'mcp-console' }),
    false,
  );
  assert.equal(
    shouldSendHostBrowserResize({ width: 1023, interactive: true, clientId: 'mcp-console' }),
    false,
  );

  // Narrow read-only AGENT_CONTROL desktop window must not crush the Agent viewport
  assert.equal(
    shouldSendHostBrowserResize({ width: 640, interactive: false, clientId: 'local-console' }),
    false,
  );

  // Wide desktop viewports (>= 1024px) are allowed across both console modes
  assert.equal(
    shouldSendHostBrowserResize({ width: 1024, interactive: false, clientId: 'mcp-console' }),
    true,
  );
  assert.equal(
    shouldSendHostBrowserResize({ width: 1280, interactive: false, clientId: 'local-console' }),
    true,
  );

  // Interactive local desktop HUMAN_TAKEOVER allows explicit narrow window resizes
  assert.equal(
    shouldSendHostBrowserResize({ width: 640, interactive: true, clientId: 'local-console' }),
    true,
  );

  // Degenerate measurements are rejected
  assert.equal(
    shouldSendHostBrowserResize({ width: 0, interactive: true, clientId: 'local-console' }),
    false,
  );
  assert.equal(
    shouldSendHostBrowserResize({ width: Number.NaN, interactive: true, clientId: 'local-console' }),
    false,
  );

  const vpSrc = readFileSync(resolve(consoleRoot, 'src/components/HostBrowserViewport.tsx'), 'utf8');
  assert.match(vpSrc, /!shouldSendHostBrowserResize\(/);
});

test('HostBrowserViewport IME composition controller dispatches CJK/dead-key char events without duplicating ASCII or breaking shortcuts', async () => {
  const {
    HostBrowserViewport,
    buildHostBrowserCharMessages,
    createHostBrowserImeController,
    isHostBrowserImeKeyEvent,
  } = await import('../src/components/HostBrowserViewport');

  assert.equal(isHostBrowserImeKeyEvent({ isComposing: true, key: 'a' }), true);
  assert.equal(isHostBrowserImeKeyEvent({ keyCode: 229, key: 'Enter' }), true);
  assert.equal(isHostBrowserImeKeyEvent({ key: 'Process' }), true);
  assert.equal(isHostBrowserImeKeyEvent({ key: 'Dead' }), true);
  assert.equal(isHostBrowserImeKeyEvent({ key: 'a', keyCode: 65 }), false);

  // Multi-character CJK phrases & surrogate-pair emoji split per Unicode code point
  assert.deepEqual(buildHostBrowserCharMessages('你好世界今天'), [
    { type: 'key', eventType: 'char', text: '你' },
    { type: 'key', eventType: 'char', text: '好' },
    { type: 'key', eventType: 'char', text: '世' },
    { type: 'key', eventType: 'char', text: '界' },
    { type: 'key', eventType: 'char', text: '今' },
    { type: 'key', eventType: 'char', text: '天' },
  ]);
  assert.deepEqual(buildHostBrowserCharMessages('é🚀\r\n'), [
    { type: 'key', eventType: 'char', text: 'é' },
    { type: 'key', eventType: 'char', text: '🚀' },
    { type: 'key', eventType: 'char', text: '\r' },
  ]);

  let interactive = true;
  let fakeNow = 1_000;
  const sent: Array<Record<string, unknown>> = [];
  const ime = createHostBrowserImeController({
    isInteractive: () => interactive,
    sendMessage: (msg) => {
      sent.push(msg as unknown as Record<string, unknown>);
      return true;
    },
    now: () => fakeNow,
  });

  const makeKeyEvent = (
    overrides: Partial<{
      key: string;
      code: string;
      keyCode: number;
      altKey: boolean;
      ctrlKey: boolean;
      metaKey: boolean;
      shiftKey: boolean;
      isComposing: boolean;
    }>,
  ) => {
    let prevented = false;
    let stopped = false;
    return {
      key: 'a',
      code: 'KeyA',
      keyCode: 65,
      ...overrides,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
      get prevented() {
        return prevented;
      },
      get stopped() {
        return stopped;
      },
    };
  };

  // 1. Plain ASCII keystroke calls preventDefault and never duplicates via input
  const asciiDown = makeKeyEvent({ key: 'a', code: 'KeyA', keyCode: 65 });
  const asciiUp = makeKeyEvent({ key: 'a', code: 'KeyA', keyCode: 65 });
  ime.onKeyDown(asciiDown);
  ime.onKeyUp(asciiUp);
  assert.equal(asciiDown.prevented, true);
  assert.equal(asciiUp.prevented, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].eventType, 'keyDown');
  assert.equal(sent[0].text, 'a');
  assert.equal(sent[1].eventType, 'keyUp');

  // 2. Keyboard shortcuts (Cmd+C / Ctrl+A) keep exact modifiers and no text payload
  sent.length = 0;
  const cmdC = makeKeyEvent({ key: 'c', code: 'KeyC', keyCode: 67, metaKey: true });
  ime.onKeyDown(cmdC);
  assert.equal(cmdC.prevented, true);
  assert.deepEqual(sent, [
    {
      type: 'key',
      eventType: 'keyDown',
      key: 'c',
      code: 'KeyC',
      windowsVirtualKeyCode: 67,
      modifiers: 4,
    },
  ]);

  // 3. CJK IME composition: keydowns during composition are NOT prevented and NOT sent;
  //    compositionend dispatches char events, clears sink, suppresses trailing WKWebView input & Enter keyUp
  sent.length = 0;
  const sink = { value: '' };
  const pinyinN = makeKeyEvent({ key: 'Process', code: 'KeyN', keyCode: 229, isComposing: true });
  ime.onKeyDown(pinyinN);
  assert.equal(pinyinN.prevented, false);
  ime.onCompositionStart();
  assert.equal(ime.isComposing, true);
  sink.value = 'ni';
  ime.onInput({ isComposing: true, inputType: 'insertCompositionText', data: 'ni' }, sink);
  assert.equal(sink.value, 'ni', 'must preserve preedit buffer while actively composing');

  const commitEnterDown = makeKeyEvent({ key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true });
  ime.onKeyDown(commitEnterDown);
  assert.equal(commitEnterDown.prevented, false);

  sink.value = '你好';
  ime.onCompositionEnd('你好', sink);
  assert.equal(ime.isComposing, false);
  assert.equal(sink.value, '');

  // Trailing Safari/WKWebView insertFromComposition and immediate duplicate plain input must be ignored
  ime.onInput({ isComposing: false, inputType: 'insertFromComposition', data: '你好' }, sink);
  fakeNow += 5;
  sink.value = '你好';
  ime.onInput({ isComposing: false, inputType: 'insertText', data: '你好' }, sink);

  // Stray Enter keyUp right after compositionend must be suppressed
  const commitEnterUp = makeKeyEvent({ key: 'Enter', code: 'Enter', keyCode: 13, isComposing: false });
  ime.onKeyUp(commitEnterUp);
  assert.deepEqual(sent, [
    { type: 'key', eventType: 'char', text: '你' },
    { type: 'key', eventType: 'char', text: '好' },
  ]);

  // 4. Subsequent normal Enter submits cleanly
  sent.length = 0;
  const realEnterDown = makeKeyEvent({ key: 'Enter', code: 'Enter', keyCode: 13 });
  const realEnterUp = makeKeyEvent({ key: 'Enter', code: 'Enter', keyCode: 13 });
  ime.onKeyDown(realEnterDown);
  ime.onKeyUp(realEnterUp);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].eventType, 'keyDown');
  assert.equal(sent[0].text, '\r');
  assert.equal(sent[1].eventType, 'keyUp');

  // 5. Cancelled IME composition (Escape -> empty ev.data) must send nothing
  sent.length = 0;
  ime.onCompositionStart();
  sink.value = 'ni';
  ime.onCompositionEnd('', sink);
  assert.equal(sent.length, 0);
  assert.equal(sink.value, '');

  // 6. Dead key (Option+e -> é) leaves Dead keydown unprevented and commits accented char
  sent.length = 0;
  const deadDown = makeKeyEvent({ key: 'Dead', code: 'KeyE', keyCode: 69, altKey: true });
  ime.onKeyDown(deadDown);
  assert.equal(deadDown.prevented, false);
  ime.onKeyUp(makeKeyEvent({ key: 'e', code: 'KeyE', keyCode: 69 }));
  fakeNow += 200;
  sink.value = 'é';
  ime.onInput({ isComposing: false, inputType: 'insertText', data: 'é' }, sink);
  assert.deepEqual(sent, [{ type: 'key', eventType: 'char', text: 'é' }]);
  assert.equal(sink.value, '');

  // 7. Read-only AGENT_CONTROL blocks all IME/keyboard dispatch
  sent.length = 0;
  interactive = false;
  ime.onCompositionStart();
  ime.onCompositionEnd('测试', sink);
  ime.onPaste('粘贴', sink);
  assert.equal(sent.length, 0);

  // 8. SSR includes accessible hidden IME textarea sink and keyboard hint aria-describedby
  const interactiveHtml = renderToStaticMarkup(
    React.createElement(HostBrowserViewport, { interactive: true }),
  );
  assert.match(interactiveHtml, /<textarea[^>]*class="hi0-host-browser-ime-input"/);
  assert.match(interactiveHtml, /data-ime-sink="true"/);
  const hintIdMatch = interactiveHtml.match(
    /<div[^>]*id="([^"]+)"[^>]*class="hi0-host-browser-kbd-hint"/,
  );
  assert.ok(hintIdMatch, 'interactive viewport should render keyboard hint element with id');
  const hintId = hintIdMatch[1];
  assert.match(
    interactiveHtml,
    new RegExp(`<canvas[^>]*aria-describedby="${hintId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
  );
  assert.match(
    interactiveHtml,
    new RegExp(`<textarea[^>]*aria-describedby="${hintId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
  );

  const readOnlyHtml = renderToStaticMarkup(
    React.createElement(HostBrowserViewport, { interactive: false }),
  );
  assert.match(readOnlyHtml, /<textarea[^>]*class="hi0-host-browser-ime-input"[^>]*readonly=""/i);
  assert.doesNotMatch(readOnlyHtml, /class="hi0-host-browser-kbd-hint"/);
});

test('HostBrowserViewport IME controller exits capture on Shift+Escape without breaking Tab, plain Escape, or active IME composition', async () => {
  const { createHostBrowserImeController, isHostBrowserExitShortcut } = await import(
    '../src/components/HostBrowserViewport'
  );

  assert.equal(isHostBrowserExitShortcut({ key: 'Escape', code: 'Escape', shiftKey: true }), true);
  assert.equal(isHostBrowserExitShortcut({ key: 'Escape', code: 'Escape', shiftKey: false }), false);
  assert.equal(
    isHostBrowserExitShortcut({ key: 'Escape', code: 'Escape', shiftKey: true, ctrlKey: true }),
    false,
  );
  assert.equal(
    isHostBrowserExitShortcut({ key: 'Escape', code: 'Escape', shiftKey: true, metaKey: true }),
    false,
  );
  assert.equal(isHostBrowserExitShortcut({ key: 'Tab', code: 'Tab', shiftKey: true }), false);

  let exitCount = 0;
  const sent: Array<Record<string, unknown>> = [];
  const ime = createHostBrowserImeController({
    isInteractive: () => true,
    sendMessage: (msg) => {
      sent.push(msg as unknown as Record<string, unknown>);
      return true;
    },
    onExitCapture: () => {
      exitCount += 1;
    },
  });

  const makeKeyEvent = (
    overrides: Partial<{
      key: string;
      code: string;
      keyCode: number;
      altKey: boolean;
      ctrlKey: boolean;
      metaKey: boolean;
      shiftKey: boolean;
      isComposing: boolean;
    }>,
  ) => {
    let prevented = false;
    let stopped = false;
    return {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      ...overrides,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
      get prevented() {
        return prevented;
      },
      get stopped() {
        return stopped;
      },
    };
  };

  // 1. Shift+Escape triggers exit callback without sending CDP key messages and suppresses trailing keyUp
  const exitDown = makeKeyEvent({ key: 'Escape', code: 'Escape', keyCode: 27, shiftKey: true });
  const exitUp = makeKeyEvent({ key: 'Escape', code: 'Escape', keyCode: 27, shiftKey: true });
  ime.onKeyDown(exitDown);
  ime.onKeyUp(exitUp);
  assert.equal(exitCount, 1);
  assert.equal(exitDown.prevented, true);
  assert.equal(exitDown.stopped, true);
  assert.equal(sent.length, 0);

  // 2. Plain Escape, Tab, and Shift+Tab still forward to CDP while captured
  const plainEsc = makeKeyEvent({ key: 'Escape', code: 'Escape', keyCode: 27, shiftKey: false });
  const tabKey = makeKeyEvent({ key: 'Tab', code: 'Tab', keyCode: 9, shiftKey: false });
  const shiftTabKey = makeKeyEvent({ key: 'Tab', code: 'Tab', keyCode: 9, shiftKey: true });
  ime.onKeyDown(plainEsc);
  ime.onKeyDown(tabKey);
  ime.onKeyDown(shiftTabKey);
  assert.equal(exitCount, 1);
  assert.equal(plainEsc.prevented, true);
  assert.equal(tabKey.prevented, true);
  assert.equal(shiftTabKey.prevented, true);
  assert.deepEqual(
    sent.map((m) => ({ eventType: m.eventType, key: m.key, modifiers: m.modifiers })),
    [
      { eventType: 'keyDown', key: 'Escape', modifiers: 0 },
      { eventType: 'keyDown', key: 'Tab', modifiers: 0 },
      { eventType: 'keyDown', key: 'Tab', modifiers: 8 },
    ],
  );

  // 3. Active IME composition ignores Shift+Escape so CJK composition is not broken
  sent.length = 0;
  const sink = { value: 'zhong' };
  ime.onCompositionStart();
  const composingExit = makeKeyEvent({
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
    shiftKey: true,
    isComposing: true,
  });
  ime.onKeyDown(composingExit);
  assert.equal(exitCount, 1, 'must not exit capture while composing');
  assert.equal(composingExit.prevented, false);
  assert.equal(ime.isComposing, true);
  assert.equal(sent.length, 0);

  // Finishing composition commits cleanly, and subsequent Shift+Escape exits again
  ime.onCompositionEnd('中', sink);
  assert.deepEqual(sent, [{ type: 'key', eventType: 'char', text: '中' }]);
  sent.length = 0;
  const postComposeExit = makeKeyEvent({ key: 'Escape', code: 'Escape', keyCode: 27, shiftKey: true });
  ime.onKeyDown(postComposeExit);
  assert.equal(exitCount, 2);
  assert.equal(sent.length, 0);

  // 4. CSS defines a visible 2px inset focus ring on :focus-within using var(--hi0-accent)
  const css = readFileSync(resolve(consoleRoot, 'src/components/hi0-browser.css'), 'utf8');
  assert.match(css, /\.hi0-host-browser-viewport:focus-within(?:::after)?\s*\{[\s\S]*?2px var\(--hi0-accent\)/);
});

test('resolveHostBrowserTargetViewport computes aspect-matched >=1024px desktop viewport for narrow sidebars with zero black letterbox bars', async () => {
  const {
    computeContainedRect,
    MAX_UNATTENDED_BROWSER_RESIZE_HEIGHT,
    MIN_UNATTENDED_BROWSER_RESIZE_HEIGHT,
    MIN_UNATTENDED_BROWSER_RESIZE_WIDTH,
    resolveHostBrowserTargetViewport,
    shouldSendHostBrowserResize,
  } = await import('../src/components/HostBrowserViewport');

  assert.equal(MIN_UNATTENDED_BROWSER_RESIZE_WIDTH, 1024);
  assert.equal(MIN_UNATTENDED_BROWSER_RESIZE_HEIGHT, 640);
  assert.equal(MAX_UNATTENDED_BROWSER_RESIZE_HEIGHT, 1800);

  // Portrait Antigravity MCP sidebar (360 x 376.5) -> 1024 x 1071 (exact aspect ratio, desktop width >= 1024)
  const sidebarTarget = resolveHostBrowserTargetViewport({
    width: 360,
    height: 376.5,
    interactive: false,
    clientId: 'mcp-console',
  });
  assert.deepEqual(sidebarTarget, { width: 1024, height: 1071 });
  assert.equal(
    shouldSendHostBrowserResize({
      width: sidebarTarget!.width,
      interactive: false,
      clientId: 'mcp-console',
    }),
    true,
  );
  // Rendered inside 360x376 container -> zero top/bottom black bars!
  const contained = computeContainedRect(360, 376, sidebarTarget!.width, sidebarTarget!.height);
  assert.equal(contained.top, 0);
  assert.equal(contained.height, 376);
  assert.ok(contained.width >= 359);

  // Tall narrow MCP sidebar clamps height cleanly at 1800
  assert.deepEqual(
    resolveHostBrowserTargetViewport({
      width: 360,
      height: 760,
      interactive: true,
      clientId: 'mcp-console',
    }),
    { width: 1024, height: 1800 },
  );

  // Short wide narrow pane clamps height cleanly at 640
  assert.deepEqual(
    resolveHostBrowserTargetViewport({
      width: 800,
      height: 300,
      interactive: false,
      clientId: 'mcp-app:desktop',
    }),
    { width: 1024, height: 640 },
  );

  // Narrow read-only AGENT_CONTROL local desktop window also preserves >=1024 desktop layout
  assert.deepEqual(
    resolveHostBrowserTargetViewport({
      width: 640,
      height: 760,
      interactive: false,
      clientId: 'local-console',
    }),
    { width: 1024, height: 1216 },
  );

  // Wide desktop viewports keep width >= 1024 and clamp height to [640, 1800]
  assert.deepEqual(
    resolveHostBrowserTargetViewport({
      width: 1440,
      height: 900,
      interactive: false,
      clientId: 'local-console',
    }),
    { width: 1440, height: 900 },
  );
  assert.deepEqual(
    resolveHostBrowserTargetViewport({
      width: 1280,
      height: 480,
      interactive: false,
      clientId: 'mcp-console',
    }),
    { width: 1280, height: 640 },
  );

  // Interactive local desktop HUMAN_TAKEOVER keeps full interactive bounds (including < 1024)
  assert.deepEqual(
    resolveHostBrowserTargetViewport({
      width: 640,
      height: 480,
      interactive: true,
      clientId: 'local-console',
    }),
    { width: 640, height: 480 },
  );

  // Degenerate / transient < 100px measurements return null
  assert.equal(
    resolveHostBrowserTargetViewport({
      width: 80,
      height: 400,
      interactive: false,
      clientId: 'mcp-console',
    }),
    null,
  );
  assert.equal(
    resolveHostBrowserTargetViewport({
      width: Number.NaN,
      height: 600,
      interactive: true,
      clientId: 'local-console',
    }),
    null,
  );

  const vpSrc = readFileSync(resolve(consoleRoot, 'src/components/HostBrowserViewport.tsx'), 'utf8');
  assert.match(vpSrc, /resolveHostBrowserTargetViewport\(/);
});

test('resolveHostBrowserSurfaceHandoff coordinates Host Browser vs Wayland z-order and visibility on activeSurface', async () => {
  const {
    normalizeHostBrowserActiveSurface,
    resolveHostBrowserSurfaceHandoff,
  } = await import('../src/components/HostBrowserViewport');
  const { Hi0BrowserWindow } = await import('../src/components/Hi0BrowserWindow');

  assert.equal(normalizeHostBrowserActiveSurface('host-browser'), 'host-browser');
  assert.equal(normalizeHostBrowserActiveSurface('wayland'), 'wayland');
  assert.equal(normalizeHostBrowserActiveSurface(null), null);
  assert.equal(normalizeHostBrowserActiveSurface('invalid'), undefined);
  assert.equal(normalizeHostBrowserActiveSurface(undefined), undefined);

  // 1. activeSurface === 'wayland' during AGENT_CONTROL -> lowers Host Browser z-index strictly below Wayland apps without hiding (D12)
  const lowerInAgentDecision = resolveHostBrowserSurfaceHandoff({
    isHostBrowserMode: true,
    hasBrowserTabs: true,
    activeSurface: 'wayland',
    isAgentControl: true,
    visibleWaylandCount: 2,
    waylandWindowZIndices: [104, 108],
    currentBrowserZ: 112,
    currentBrowserFocused: true,
    currentBrowserMinimized: false,
    currentBrowserYielded: false,
  });
  assert.equal(lowerInAgentDecision.action, 'lower');
  assert.equal(lowerInAgentDecision.nextYielded, false);
  assert.equal(lowerInAgentDecision.nextFocused, false);
  assert.equal(lowerInAgentDecision.loweredZIndex, 103);

  // 2. activeSurface === 'host-browser' -> restores from minimized & raises to front
  const raiseDecision = resolveHostBrowserSurfaceHandoff({
    isHostBrowserMode: true,
    hasBrowserTabs: true,
    activeSurface: 'host-browser',
    isAgentControl: true,
    visibleWaylandCount: 2,
    waylandWindowZIndices: [104, 108],
    currentBrowserZ: 103,
    currentBrowserFocused: false,
    currentBrowserMinimized: true,
    currentBrowserYielded: false,
  });
  assert.equal(raiseDecision.action, 'raise');
  assert.equal(raiseDecision.nextYielded, false);
  assert.equal(raiseDecision.nextMinimized, false);
  assert.equal(raiseDecision.nextFocused, true);

  // 3. Non-browser Wayland window activates during AGENT_CONTROL even before activeSurface updates -> lowers behind Wayland without hiding
  const waylandActivateDecision = resolveHostBrowserSurfaceHandoff({
    isHostBrowserMode: true,
    hasBrowserTabs: true,
    activeSurface: null,
    isAgentControl: true,
    visibleWaylandCount: 1,
    waylandWindowZIndices: [101],
    currentBrowserZ: 105,
    currentBrowserFocused: true,
    currentBrowserMinimized: false,
    currentBrowserYielded: false,
    waylandWindowActivatedInAgentControl: true,
  });
  assert.equal(waylandActivateDecision.action, 'lower');
  assert.equal(waylandActivateDecision.nextYielded, false);
  assert.equal(waylandActivateDecision.nextFocused, false);
  assert.equal(waylandActivateDecision.loweredZIndex, 100);

  // 4. Outside AGENT_CONTROL (HUMAN_TAKEOVER), activeSurface === 'wayland' lowers z-index without hiding browser
  const humanLowerDecision = resolveHostBrowserSurfaceHandoff({
    isHostBrowserMode: true,
    hasBrowserTabs: true,
    activeSurface: 'wayland',
    isAgentControl: false,
    visibleWaylandCount: 1,
    waylandWindowZIndices: [110],
    currentBrowserZ: 115,
    currentBrowserFocused: true,
    currentBrowserMinimized: false,
    currentBrowserYielded: false,
  });
  assert.equal(humanLowerDecision.action, 'lower');
  assert.equal(humanLowerDecision.nextYielded, false);
  assert.equal(humanLowerDecision.nextFocused, false);
  assert.equal(humanLowerDecision.loweredZIndex, 109);

  // 5. All Wayland windows closed while yielded -> automatically restores browser
  const restoreWhenWaylandEmpty = resolveHostBrowserSurfaceHandoff({
    isHostBrowserMode: true,
    hasBrowserTabs: true,
    activeSurface: null,
    isAgentControl: false,
    visibleWaylandCount: 0,
    waylandWindowZIndices: [],
    currentBrowserZ: 99,
    currentBrowserFocused: false,
    currentBrowserMinimized: false,
    currentBrowserYielded: true,
  });
  assert.equal(restoreWhenWaylandEmpty.action, 'raise');
  assert.equal(restoreWhenWaylandEmpty.nextYielded, false);

  // 6. SSR verification: Hi0BrowserWindow renders inline navigation error alerts and Chrome/Edge/Brave install guide card
  const errorAndGuideHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      tabs: [],
      activeTabId: null,
      rect: { x: 20, y: 66, width: 900, height: 600 },
      maximized: false,
      focused: true,
      zIndex: 120,
      viewportRef: { current: null },
      unavailableReason: 'no_host_browser',
      navigationError: 'Enter a valid http:// or https:// URL',
      onDismissNavigationError: () => undefined,
      onRetryAvailability: () => undefined,
      onFocus: () => undefined,
      onRectChange: () => undefined,
      onToggleMaximize: () => undefined,
      onMinimize: () => undefined,
      onCloseAll: () => undefined,
      onSelectTab: () => undefined,
      onNewTab: () => undefined,
      onCloseTab: () => undefined,
      onNavigate: () => undefined,
      onHistory: () => undefined,
    }),
  );
  assert.match(errorAndGuideHtml, /role="alert"/, 'omnibar error must render inline alert');
  assert.match(errorAndGuideHtml, /Enter a valid http:\/\/ or https:\/\/ URL/);
  assert.match(errorAndGuideHtml, /hi0-browser-guide/, 'missing host browser must show friendly install guide card');
  assert.match(errorAndGuideHtml, /Google Chrome/);
  assert.match(errorAndGuideHtml, /Microsoft Edge/);
  assert.match(errorAndGuideHtml, /Brave/);
});

test('shouldYieldViewportResizeToDesktop prevents narrow MCP sidebar from fighting wide desktop viewer', async () => {
  const { shouldYieldViewportResizeToDesktop } = await import(
    '../src/components/HostBrowserViewport'
  );

  // Narrow MCP sidebar yields when remote viewport is already wider (>= 1024x640)
  assert.equal(
    shouldYieldViewportResizeToDesktop({
      clientId: 'mcp-console',
      width: 380,
      remoteViewport: { width: 1280, height: 800 },
    }),
    true,
  );
  assert.equal(
    shouldYieldViewportResizeToDesktop({
      clientId: 'mcp-app:desktop',
      width: 420,
      remoteViewport: { width: 1440, height: 900 },
    }),
    true,
  );
  // Desktop console owns viewport sizing
  assert.equal(
    shouldYieldViewportResizeToDesktop({
      clientId: 'local-console',
      width: 1280,
      remoteViewport: { width: 1024, height: 768 },
    }),
    false,
  );
  // Wide MCP viewer (>= 1024px) does not yield
  assert.equal(
    shouldYieldViewportResizeToDesktop({
      clientId: 'mcp-console',
      width: 1200,
      remoteViewport: { width: 1280, height: 800 },
    }),
    false,
  );
  // Narrow MCP sidebar with no existing remote viewport does not yield
  assert.equal(
    shouldYieldViewportResizeToDesktop({
      clientId: 'mcp-console',
      width: 380,
      remoteViewport: null,
    }),
    false,
  );
  // Narrow MCP sidebar does NOT yield when Hub reports no standalone desktop viewer is connected
  assert.equal(
    shouldYieldViewportResizeToDesktop({
      clientId: 'mcp-console',
      width: 671,
      remoteViewport: { width: 1280, height: 800 },
      hasDesktopViewer: false,
    }),
    false,
  );
  assert.equal(
    shouldYieldViewportResizeToDesktop({
      clientId: 'mcp-console',
      width: 671,
      remoteViewport: { width: 1280, height: 800 },
      hasDesktopViewer: true,
    }),
    true,
  );
});

test('resolveHostBrowserDisplayDims guards <canvas> against aspect-ratio stretch on bitmap/viewport drift', async () => {
  const { resolveHostBrowserDisplayDims } = await import('../src/components/HostBrowserViewport');

  // Matching aspect ratios prefer logical serverViewport
  assert.deepEqual(
    resolveHostBrowserDisplayDims({
      serverViewport: { width: 1280, height: 800 },
      lastBitmapSize: { width: 2560, height: 1600 },
    }),
    { width: 1280, height: 800 },
  );

  // >3% aspect-ratio divergence locks to actual decoded bitmap dimensions so pixels never stretch
  assert.deepEqual(
    resolveHostBrowserDisplayDims({
      serverViewport: { width: 1160, height: 646 },
      lastBitmapSize: { width: 2048, height: 1480 },
    }),
    { width: 2048, height: 1480 },
  );

  // Clean fallback chain when serverViewport or bitmap is absent
  assert.deepEqual(
    resolveHostBrowserDisplayDims({
      serverViewport: null,
      lastFrameSize: { width: 1024, height: 640 },
      lastBitmapSize: null,
    }),
    { width: 1024, height: 640 },
  );
});

test('Hi0BrowserWindow masks dedicated preview origin, legacy space-preview tokens, new-tab, and DevPortProxy URLs (D11 + D7)', async () => {
  const { Hi0BrowserWindow, splitDisplayUrl } = await import('../src/components/Hi0BrowserWindow');

  // 1. Dedicated preview origin (/preview/<token>/<relPath>) masks secret token cleanly
  const secretToken = '0123456789abcdef0123456789abcdef0123456789abcdef';
  const dedicatedPreviewUrl = `http://127.0.0.1:49210/preview/${secretToken}/reports/q4%20summary.html?view=full#chart`;
  const dedicatedSplit = splitDisplayUrl(dedicatedPreviewUrl);
  assert.equal(dedicatedSplit.host, 'workspace');
  assert.equal(dedicatedSplit.path, '/reports/q4 summary.html?view=full#chart');
  assert.equal(dedicatedSplit.editable, '/workspace/reports/q4 summary.html');
  assert.ok(!dedicatedSplit.host.includes(secretToken));
  assert.ok(!dedicatedSplit.path.includes(secretToken));
  assert.ok(!dedicatedSplit.editable.includes(secretToken));

  // 2. Legacy /api/space-preview/<token>/<relPath> also stays masked
  const legacyPreviewUrl = `http://127.0.0.1:19876/api/space-preview/${secretToken}/reports/q4%20summary.html?view=full#chart`;
  const legacySplit = splitDisplayUrl(legacyPreviewUrl);
  assert.equal(legacySplit.host, 'workspace');
  assert.equal(legacySplit.path, '/reports/q4 summary.html?view=full#chart');
  assert.equal(legacySplit.editable, '/workspace/reports/q4 summary.html');

  // 3. Dedicated preview origin /new-tab renders as New Tab with empty editable URL
  const newTabSplit = splitDisplayUrl('http://127.0.0.1:49210/new-tab');
  assert.equal(newTabSplit.editable, '');
  assert.equal(newTabSplit.path, '');

  // 4. DevPortProxy (<port>.hi0.localhost) renders cleanly as localhost:<port>
  const devPortSplit = splitDisplayUrl('http://5173.hi0.localhost:19876/dashboard?tab=1');
  assert.equal(devPortSplit.host, 'localhost:5173');
  assert.equal(devPortSplit.path, '/dashboard?tab=1');

  // 4b. Named DevPortProxy (<alias>.hi0.localhost:<hubPort>) masks Hub port as clean <alias>.hi0.localhost
  const namedDevPortSplit = splitDisplayUrl('http://demo-app.hi0.localhost:1108/settings?tab=2');
  assert.equal(namedDevPortSplit.host, 'demo-app.hi0.localhost');
  assert.equal(namedDevPortSplit.path, '/settings?tab=2');
  assert.equal(namedDevPortSplit.kind, 'localhost');
  assert.equal(namedDevPortSplit.editable, 'http://demo-app.hi0.localhost:1108/settings?tab=2');

  const previewWinHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      tabs: [{ id: 't-prev', appId: 'chromium', title: 'Q4 Summary', url: dedicatedPreviewUrl }],
      activeTabId: 't-prev',
      rect: { x: 20, y: 66, width: 900, height: 600 },
      maximized: false,
      focused: true,
      zIndex: 120,
      viewportRef: { current: null },
      onFocus: () => undefined,
      onRectChange: () => undefined,
      onToggleMaximize: () => undefined,
      onMinimize: () => undefined,
      onCloseAll: () => undefined,
      onSelectTab: () => undefined,
      onNewTab: () => undefined,
      onCloseTab: () => undefined,
      onNavigate: () => undefined,
      onHistory: () => undefined,
    }),
  );
  assert.ok(
    !previewWinHtml.includes(secretToken),
    'preview token must never appear in rendered Hi0BrowserWindow markup',
  );
  assert.match(previewWinHtml, /workspace/);

  // Structural regression checks on WlandStage.tsx (D7 + D12 hard cut)
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.doesNotMatch(stageSrc, /parseHostedWaylandBrowserTabId/, 'container-wayland /browser/t/ DOM reparenting must stay deleted');
  assert.doesNotMatch(stageSrc, /isLegacyLinuxFilesAppId/, 'nautilus force-kill loop must stay deleted');
  assert.match(stageSrc, /computeAgentStageWindowFits\(/);
  assert.match(stageSrc, /resolveHostBrowserSurfaceHandoff\(/);
  assert.doesNotMatch(
    stageSrc,
    /const targetLeft = Math\.round\(\(stageVp\.width - surfW \* s\) \/ 2\)/,
    'per-window center collapse bug must stay removed',
  );
  assert.doesNotMatch(
    stageSrc,
    /setInterval\([\s\S]{0,160}refreshBrowserTabsRef/,
    'WlandStage must not poll /api/browser/tabs on an interval when WS pushes live tabs',
  );
  assert.match(
    stageSrc,
    /lastReportedWindowsJsonRef/,
    'WlandStage must deduplicate POST /api/windows/state payloads',
  );

  const controllerSrc = readFileSync(
    resolve(consoleRoot, 'src/components/host-browser-helpers.ts'),
    'utf8',
  );
  assert.match(
    controllerSrc,
    /stateOnly:\s*true/,
    'Hidden Host Browser controller must use lightweight stateOnly=1 WS',
  );
  assert.doesNotMatch(
    controllerSrc,
    /setInterval\([\s\S]{0,180}refreshStatusRef/,
    'useHostBrowserController must not poll /api/browser/status on a 200ms timer',
  );
});

test('Hi0BrowserWindow renders minimalist search-only New Tab, loading bar, and context menu without right-toolbar clutter', async () => {
  const {
    Hi0BrowserWindow,
    isNewTabBrowserUrl,
  } = await import('../src/components/Hi0BrowserWindow');

  assert.equal(isNewTabBrowserUrl(''), true);
  assert.equal(isNewTabBrowserUrl('about:blank'), true);
  assert.equal(isNewTabBrowserUrl('http://127.0.0.1:49210/new-tab?locale=zh-Hans'), true);
  assert.equal(isNewTabBrowserUrl('https://github.com/trending'), false);

  const baseProps = {
    rect: { x: 20, y: 66, width: 960, height: 640 },
    maximized: false,
    focused: true,
    zIndex: 120,
    viewportRef: { current: null },
    onFocus: () => undefined,
    onRectChange: () => undefined,
    onToggleMaximize: () => undefined,
    onMinimize: () => undefined,
    onCloseAll: () => undefined,
    onSelectTab: () => undefined,
    onNewTab: () => undefined,
    onCloseTab: () => undefined,
    onNavigate: () => undefined,
    onHistory: () => undefined,
  };

  // 1. New Tab renders ONLY the centered large search box (no recent-sites grid or placeholder card)
  //    and always masks raw 127.0.0.1:<port>/new-tab tab titles to the localized New Tab label
  const newTabHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [
        {
          id: 't-new',
          appId: 'chromium',
          title: '127.0.0.1:49210/new-tab?locale=zh-Hans',
          url: 'http://127.0.0.1:49210/new-tab?locale=zh-Hans',
        },
      ],
      activeTabId: 't-new',
    }),
  );
  assert.match(newTabHtml, /hi0-browser-newtab__form/);
  assert.match(newTabHtml, /hi0-browser-newtab__input/);
  assert.match(newTabHtml, /hi0-browser-newtab__submit/);
  assert.doesNotMatch(newTabHtml, /hi0-browser-actions-group/);
  assert.doesNotMatch(newTabHtml, /127\.0\.0\.1:49210/);

  // 2. Loading web page renders 2px progress bar, tab spinner & context menu (no right toolbar/overflow menu)
  const loadingPageHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [
        {
          id: 't-web',
          appId: 'chromium',
          title: 'GitHub',
          url: 'https://github.com/trending',
          canGoBack: true,
          canGoForward: false,
          loading: true,
        },
      ],
      activeTabId: 't-web',
      contextMenu: {
        clientX: 300,
        clientY: 260,
        linkUrl: 'https://github.com/explore',
        selectionText: 'Trending',
      },
    }),
  );
  assert.match(loadingPageHtml, /hi0-browser-progress" data-loading="true"/);
  assert.match(loadingPageHtml, /hi0-browser-tab-spinner/);
  assert.match(loadingPageHtml, /hi0-browser-menu--context/);
  assert.doesNotMatch(loadingPageHtml, /hi0-browser-actions-group/);
  assert.doesNotMatch(loadingPageHtml, /hi0-browser-newtab__form/);
});

test('MCP sidebar viewerToken hot-update, focus wakeup, and reconnectWakeKey sync prevent stale reconnecting panes', async () => {
  const {
    appendViewerTokenToUrl,
    getMcpViewerToken,
    onMcpViewerTokenChange,
    setMcpViewerTokenForTest,
    updateMcpViewerToken,
  } = await import('../src/lib/hub-auth');

  setMcpViewerTokenForTest('old-token-1111111111111111');
  const seen: Array<string | null> = [];
  const unsub = onMcpViewerTokenChange((tok) => seen.push(tok));
  try {
    assert.equal(updateMcpViewerToken('old-token-1111111111111111'), false);
    assert.equal(seen.length, 0);

    assert.equal(updateMcpViewerToken('new-token-2222222222222222'), true);
    assert.equal(getMcpViewerToken(), 'new-token-2222222222222222');
    assert.deepEqual(seen, ['new-token-2222222222222222']);
    assert.equal(
      appendViewerTokenToUrl('ws://127.0.0.1:1108/ws/host-browser?clientId=mcp-console'),
      'ws://127.0.0.1:1108/ws/host-browser?clientId=mcp-console&viewerToken=new-token-2222222222222222',
    );
  } finally {
    unsub();
    setMcpViewerTokenForTest(null);
  }

  const vpSrc = readFileSync(resolve(consoleRoot, 'src/components/HostBrowserViewport.tsx'), 'utf8');
  const helperSrc = readFileSync(
    resolve(consoleRoot, 'src/components/host-browser-helpers.ts'),
    'utf8',
  );
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const rwsSrc = readFileSync(resolve(consoleRoot, 'src/lib/reconnecting-ws.ts'), 'utf8');

  assert.match(helperSrc, /window\.addEventListener\('focus',\s*onVisibilityOrOnline\)/);
  assert.match(helperSrc, /onMcpViewerTokenChange\(/);
  assert.match(helperSrc, /requestMcpViewerTokenRefresh\(/);
  assert.match(vpSrc, /createManagedHostBrowserSocket\(/);
  assert.match(vpSrc, /reconnectWakeKey\?:/);
  assert.match(stageSrc, /reconnectWakeKey=\{controlState\}/);
  assert.match(appSrc, /updateMcpViewerToken\(msg\.viewerToken\.trim\(\)\)/);
  assert.match(appSrc, /new ReconnectingWebSocket\(/);
  assert.match(rwsSrc, /addEventListener\('focus',\s*this\.handleWake\)/);
});

test('Spatial Overview Canvas multi-window 1280x800 Fit-All tiling + obstacle avoidance + pan/zoom + source link highlighting + CSS matte compliance', async () => {
  const {
    Hi0BrowserWindow,
    SPATIAL_WINDOW_BASE_HEADER_HEIGHT,
    SPATIAL_WINDOW_BODY_HEIGHT,
    SPATIAL_WINDOW_BODY_WIDTH,
    buildBrowserTabSnapshotUrl,
    computeSpatialCanvasLayout,
    isCameraAtFitAll,
    matchBrowserTabBySourceUrl,
    panSpatialCamera,
    resolveEffectiveBrowserLayoutMode,
    resolveOptimalSafeInsetsForObstacle,
    zoomSpatialCameraAtPoint,
  } = await import('../src/components/Hi0BrowserWindow');
  const { resolveHostBrowserTargetViewport } = await import(
    '../src/components/HostBrowserViewport'
  );

  // 1. Pure layout mode resolver: 0..1 tabs -> single, 2+ tabs -> Spatial Overview Canvas ('overview') by default
  assert.equal(resolveEffectiveBrowserLayoutMode(0, null), 'single');
  assert.equal(resolveEffectiveBrowserLayoutMode(1, 'strip'), 'single');
  assert.equal(resolveEffectiveBrowserLayoutMode(1, 'overview'), 'single');
  assert.equal(resolveEffectiveBrowserLayoutMode(2, null), 'overview');
  assert.equal(resolveEffectiveBrowserLayoutMode(5, 'strip'), 'overview');
  assert.equal(resolveEffectiveBrowserLayoutMode(5, 'overview'), 'overview');
  assert.equal(resolveEffectiveBrowserLayoutMode(5, 'single'), 'single');

  // 2. preserveDesktopLayout preserves desktop landscape viewport (>= 1024px)
  assert.deepEqual(
    resolveHostBrowserTargetViewport({
      width: 640,
      height: 620,
      interactive: true,
      clientId: 'local-console',
      preserveDesktopLayout: true,
    }),
    { width: 1024, height: 992 },
  );
  assert.deepEqual(
    resolveHostBrowserTargetViewport({
      width: 1280,
      height: 800,
      interactive: true,
      clientId: 'local-console',
      preserveDesktopLayout: true,
    }),
    { width: 1280, height: 800 },
  );

  // 3. Spatial Overview Canvas layout math: 2, 5, and 6 real pages all render at native 1280x800 desktop proportions
  //    and 100% of cards fit simultaneously inside the unobstructed stage work area (zero off-screen scrollbar clipping!)
  for (const pageCount of [2, 5, 6] as const) {
    const ids = Array.from({ length: pageCount }, (_, i) => `page-${i + 1}`);
    const stageSize = { width: 1360, height: 740 };
    const layout = computeSpatialCanvasLayout(ids, stageSize);
    assert.equal(layout.cards.length, pageCount);
    for (const card of layout.cards) {
      assert.equal(card.bodyWidth, SPATIAL_WINDOW_BODY_WIDTH);
      assert.equal(card.bodyHeight, SPATIAL_WINDOW_BODY_HEIGHT);
      assert.equal(
        Math.round(card.headerHeight * layout.headerCounterScale),
        SPATIAL_WINDOW_BASE_HEADER_HEIGHT,
      );
      const screenLeft = layout.fitCamera.translateX + card.x * layout.fitCamera.scale;
      const screenTop = layout.fitCamera.translateY + card.y * layout.fitCamera.scale;
      const screenRight = screenLeft + card.width * layout.fitCamera.scale;
      const screenBottom = screenTop + card.height * layout.fitCamera.scale;
      assert.ok(screenLeft >= layout.workArea.left - 1);
      assert.ok(screenTop >= layout.workArea.top - 1);
      assert.ok(screenRight <= layout.workArea.left + layout.workArea.width + 1);
      assert.ok(screenBottom <= layout.workArea.top + layout.workArea.height + 1);
    }
  }

  // 4. Obstacle avoidance (`resolveOptimalSafeInsetsForObstacle`): keeps Spatial Canvas Fit-All 100% clear of
  //    both bottom-center Voice/Output Surface and right-docked Side Panel
  const canvasBox = { left: 40, top: 100, right: 1400, bottom: 840 };
  assert.deepEqual(resolveOptimalSafeInsetsForObstacle(canvasBox, null), {
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  });
  const bottomVoiceDeck = { left: 390, top: 560, right: 1050, bottom: 882 };
  const bottomInsets = resolveOptimalSafeInsetsForObstacle(canvasBox, bottomVoiceDeck, 14);
  assert.ok(bottomInsets.bottom > 280);
  assert.equal(bottomInsets.top, 0);
  assert.equal(bottomInsets.left, 0);
  assert.equal(bottomInsets.right, 0);

  const avoidedLayout = computeSpatialCanvasLayout(
    ['p1', 'p2', 'p3', 'p4', 'p5'],
    { width: 1360, height: 740 },
    bottomInsets,
  );
  for (const card of avoidedLayout.cards) {
    const screenBottomInViewport =
      canvasBox.top +
      avoidedLayout.fitCamera.translateY +
      (card.y + card.height) * avoidedLayout.fitCamera.scale;
    assert.ok(
      screenBottomInViewport <= bottomVoiceDeck.top,
      `Card ${card.tabId} bottom (${screenBottomInViewport}) must stay clear above Voice/Output Surface top (${bottomVoiceDeck.top})`,
    );
  }

  const rightSidePanel = { left: 1032, top: 260, right: 1424, bottom: 884 };
  const rightInsets = resolveOptimalSafeInsetsForObstacle(canvasBox, rightSidePanel, 14);
  assert.ok(rightInsets.right > 360);
  assert.equal(rightInsets.bottom, 0);

  // 5. Cursor-focal pinch zoom + 2D pan + Fit-All predicate + URL-to-card matcher
  const baseCam = avoidedLayout.fitCamera;
  assert.equal(isCameraAtFitAll(baseCam, avoidedLayout.fitCamera), true);
  const zoomed = zoomSpatialCameraAtPoint(baseCam, { x: 420, y: 240 }, baseCam.scale * 1.45);
  assert.ok(zoomed.scale > baseCam.scale);
  assert.equal(isCameraAtFitAll(zoomed, avoidedLayout.fitCamera), false);
  const panned = panSpatialCamera(zoomed, -80, 45, {
    worldWidth: avoidedLayout.worldWidth,
    worldHeight: avoidedLayout.worldHeight,
    viewportWidth: 1360,
    viewportHeight: 740,
  });
  assert.notEqual(panned.translateX, zoomed.translateX);

  // 6. Snapshot URL builder & source-URL tab matcher
  assert.equal(
    buildBrowserTabSnapshotUrl({ id: 'tab-2', targetId: 'target-hf', snapshotSeq: 7 }),
    '/api/browser/tabs/snapshot?id=target-hf&v=7',
  );

  const fiveTabs = [
    {
      id: 't1',
      targetId: 'cdp-t1',
      appId: 'chromium',
      title: 'ArXiv AI Papers',
      url: 'https://arxiv.org/list/cs.AI/recent',
      snapshotSeq: 4,
    },
    {
      id: 't2',
      targetId: 'cdp-t2',
      appId: 'chromium',
      title: 'Hugging Face Papers',
      url: 'https://huggingface.co/papers',
      snapshotSeq: 2,
    },
    {
      id: 't3',
      targetId: 'cdp-t3',
      appId: 'chromium',
      title: 'TechCrunch AI',
      url: 'https://techcrunch.com/category/artificial-intelligence/',
      snapshotSeq: 1,
    },
    {
      id: 't4',
      targetId: 'cdp-t4',
      appId: 'chromium',
      title: 'Wayland Protocol Docs',
      url: 'https://wayland.freedesktop.org/docs/html/',
      snapshotSeq: 3,
    },
    {
      id: 't5',
      targetId: 'cdp-t5',
      appId: 'chromium',
      title: 'LWN Kernel Index',
      url: 'https://lwn.net/Kernel/',
      snapshotSeq: 5,
    },
  ];
  assert.equal(
    matchBrowserTabBySourceUrl(fiveTabs, 'https://wayland.freedesktop.org/docs/html/#chap-Protocol'),
    't4',
  );
  assert.equal(matchBrowserTabBySourceUrl(fiveTabs, 'https://www.lwn.net/Articles/999/'), 't5');
  assert.equal(matchBrowserTabBySourceUrl(fiveTabs, 'https://unopened-domain.example/foo'), null);

  const baseProps = {
    rect: { x: 24, y: 60, width: 1360, height: 740 },
    maximized: false,
    focused: true,
    zIndex: 120,
    viewportRef: { current: null },
    viewportSlot: React.createElement('div', { 'data-test-live-slot': '1' }),
    onFocus: () => undefined,
    onRectChange: () => undefined,
    onToggleMaximize: () => undefined,
    onMinimize: () => undefined,
    onCloseAll: () => undefined,
    onSelectTab: () => undefined,
    onNewTab: () => undefined,
    onCloseTab: () => undefined,
    onNavigate: () => undefined,
    onHistory: () => undefined,
  };

  // 7. Single tab renders edge-to-edge 1:1 single mode without layout switcher or spatial HUD
  const singleTabHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [fiveTabs[0]!],
      activeTabId: 't1',
    }),
  );
  assert.match(singleTabHtml, /data-layout="single"/);
  assert.doesNotMatch(singleTabHtml, /hi0-browser-tabbar/);
  assert.doesNotMatch(singleTabHtml, /role="tablist"/);
  assert.doesNotMatch(singleTabHtml, /hi0-browser-overview-return/);
  assert.doesNotMatch(singleTabHtml, /hi0-browser-spatial-card/);
  assert.doesNotMatch(singleTabHtml, /hi0-browser-canvas-hud/);
  assert.match(singleTabHtml, /data-test-live-slot="1"/);

  // 8. 5 open tabs render ALL 5 native 1280x800 window cards simultaneously on a 100% full-screen
  //    edge-to-edge frameless Spatial Overview Canvas (zero outer browser tabbar / omnibar / resize chrome),
  //    while clicking into focused `single` view restores individual webpage chrome + back-to-canvas control
  const spatialHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: fiveTabs,
      activeTabId: 't1',
      highlightedSourceUrl: 'https://wayland.freedesktop.org/docs/html/',
    }),
  );
  assert.match(spatialHtml, /data-canvas-fullscreen="true"/);
  assert.match(spatialHtml, /width:100vw;height:100vh/);
  assert.doesNotMatch(
    spatialHtml,
    /hi0-browser-tabbar/,
    'Full-screen Spatial Canvas must completely hide outer browser tab strip',
  );
  assert.doesNotMatch(
    spatialHtml,
    /hi0-browser-navbar/,
    'Full-screen Spatial Canvas must completely hide outer address/omnibar',
  );
  assert.doesNotMatch(
    spatialHtml,
    /hi0-browser-resize/,
    'Full-screen Spatial Canvas must hide floating window resize handles',
  );
  assert.match(spatialHtml, /hi0-browser-stage-track" data-layout="overview"/);
  assert.match(spatialHtml, /hi0-browser-canvas-world/);
  for (let i = 0; i < fiveTabs.length; i += 1) {
    assert.match(
      spatialHtml,
      new RegExp(`data-tab-id="t${i + 1}" data-col-index="${i}"`),
    );
  }
  assert.match(
    spatialHtml,
    /data-source-highlighted="true"[^>]*data-tab-id="t4"/,
    'Hovered source URL must highlight the matching real webpage window card on the Spatial Canvas',
  );
  assert.doesNotMatch(
    spatialHtml,
    /hi0-browser-canvas-hud/,
    'Cluttered bottom-right zoom/New Tab/Fit All HUD must remain removed',
  );
  assert.doesNotMatch(
    spatialHtml,
    /hi0-browser-niri-col__live/,
    'Static Live text badge must be replaced by active edge breathing halo',
  );
  assert.match(spatialHtml, /\/api\/browser\/tabs\/snapshot\?id=cdp-t2&amp;v=2/);
  assert.match(spatialHtml, /\/api\/browser\/tabs\/snapshot\?id=cdp-t5&amp;v=5/);
  assert.match(spatialHtml, /hi0-browser-live-slot" data-layout="overview" data-ready="true"/);
  assert.match(singleTabHtml, /hi0-browser-live-slot" data-layout="single" data-ready="true"/);

  const focusedSingleFromMultiHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: fiveTabs,
      activeTabId: 't2',
      preferredLayoutMode: 'single',
    }),
  );
  assert.doesNotMatch(focusedSingleFromMultiHtml, /data-canvas-fullscreen="true"/);
  assert.doesNotMatch(
    focusedSingleFromMultiHtml,
    /hi0-browser-tabbar/,
    'Single Focus view must unify tab switching via Tiled Overview rather than rendering a second horizontal tab bar',
  );
  assert.doesNotMatch(focusedSingleFromMultiHtml, /role="tablist"/);
  assert.match(focusedSingleFromMultiHtml, /hi0-browser-navbar/);
  assert.match(focusedSingleFromMultiHtml, /hi0-browser-overview-return/);
  assert.match(focusedSingleFromMultiHtml, /data-layout-mode="overview"/);
  assert.doesNotMatch(focusedSingleFromMultiHtml, /data-layout-mode="single"/);
  assert.doesNotMatch(focusedSingleFromMultiHtml, /data-layout-mode="strip"/);

  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const wallpaperRuleMatch = consoleCss.match(/(?:^|\n)\.hi0-wallpaper\s*\{([^}]*)\}/);
  assert.ok(wallpaperRuleMatch, '.hi0-wallpaper base rule must exist in console.css');
  assert.doesNotMatch(
    wallpaperRuleMatch[1],
    /\bwill-change\s*:/,
    '.hi0-wallpaper must not permanently promote a GPU layer with will-change at rest',
  );
  assert.doesNotMatch(
    wallpaperRuleMatch[1],
    /\bfilter\b/,
    '.hi0-wallpaper must not set or transition filter on the base wallpaper layer',
  );
  assert.match(
    consoleCss,
    /\.hi0-wallpaper__blur\s*\{[^}]*filter:\s*blur\(24px\)[^}]*transition:\s*opacity\s+440ms/s,
    'Static blurred wallpaper layer must apply dark-mode Niri-style depth-of-field blur and cross-fade opacity',
  );
  assert.match(
    consoleCss,
    /:root\[data-theme='light'\]\s+\.hi0-wallpaper__blur\s*\{[^}]*filter:\s*blur\(22px\)/s,
    'Static blurred wallpaper layer must apply light-mode depth-of-field blur',
  );
  assert.match(
    consoleCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.hi0-wallpaper__blur\s*\{[^}]*transition:\s*opacity\s+180ms\s+ease/s,
    'Reduced-motion media query must transition .hi0-wallpaper__blur opacity over 180ms instead of filter',
  );
  assert.doesNotMatch(consoleCss, /(?:-webkit-)?backdrop-filter\s*:\s*[^;]*blur\s*\(/i);

  const appTsx = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appTsx,
    /<WallpaperLayer\s+theme=\{theme\}\s+overviewActive=\{browserCanvasSummary\.overviewActive\}\s*\/>/,
    'App must pass browserCanvasSummary.overviewActive to WallpaperLayer so the blurred layer mounts on demand',
  );

  // 9. CSS matte compliance (zero backdrop-filter blur, zero hardcoded hex colors, overscroll containment)
  const browserCss = readFileSync(resolve(consoleRoot, 'src/components/hi0-browser.css'), 'utf8');
  const forbiddenBlurRe = new RegExp(
    ['backdrop', 'filter'].join('-') + '\\s*:\\s*[^;]*' + 'blur\\s*\\(',
    'i',
  );
  assert.doesNotMatch(browserCss, forbiddenBlurRe);
  assert.doesNotMatch(browserCss, /#[0-9a-fA-F]{3,8}\b/);
  assert.match(
    browserCss,
    /\.hi0-browser-live-slot\[data-layout='overview'\]\[data-ready='false'\]\s*\{[^}]*opacity:\s*0[^}]*pointer-events:\s*none/s,
  );
  assert.match(
    browserCss,
    /\.hi0-browser-stage-track\s*\{[^}]*overscroll-behavior:\s*contain/s,
  );

  // 9b. Compositor-only opacity aura pulse (no box-shadow keyframes, no box-shadow/filter card transitions, reduced-motion safe)
  const auraKeyframesMatch = browserCss.match(
    /@keyframes\s+hi0CardAuraPulse\s*\{[\s\S]*?\n\}/,
  );
  assert.ok(auraKeyframesMatch, '@keyframes hi0CardAuraPulse must exist in hi0-browser.css');
  assert.match(auraKeyframesMatch[0], /opacity\s*:\s*0\.38\b/);
  assert.match(auraKeyframesMatch[0], /opacity\s*:\s*1\b/);
  assert.doesNotMatch(
    auraKeyframesMatch[0],
    /box-shadow\s*:/i,
    '@keyframes hi0CardAuraPulse must animate opacity only, never box-shadow',
  );

  const spatialCardBaseMatch = browserCss.match(/\.hi0-browser-spatial-card\s*\{[^}]*\}/s);
  assert.ok(spatialCardBaseMatch, '.hi0-browser-spatial-card base rule must exist');
  const spatialCardTransitionMatch = spatialCardBaseMatch[0].match(/transition\s*:[^;]+;/s);
  assert.ok(spatialCardTransitionMatch, '.hi0-browser-spatial-card must declare transition');
  assert.match(spatialCardTransitionMatch[0], /\btransform\b/);
  assert.match(spatialCardTransitionMatch[0], /\bopacity\b/);
  assert.match(spatialCardTransitionMatch[0], /\bborder-color\b/);
  assert.doesNotMatch(spatialCardTransitionMatch[0], /\bbox-shadow\b/);
  assert.doesNotMatch(spatialCardTransitionMatch[0], /\bfilter\b/);

  assert.match(
    browserCss,
    /\.hi0-browser-spatial-card\[data-ai-active='true'\]::after\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0[^}]*border-radius:\s*inherit[^}]*pointer-events:\s*none[^}]*will-change:\s*opacity[^}]*box-shadow:\s*inset/s,
  );
  assert.match(
    browserCss,
    /\.hi0-spatial-deliverable\[data-streaming='true'\]::after\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0[^}]*border-radius:\s*inherit[^}]*pointer-events:\s*none[^}]*will-change:\s*opacity[^}]*box-shadow:\s*inset/s,
  );
  assert.match(
    browserCss,
    /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.hi0-browser-spatial-card\[data-ai-active='true'\]::after\s*\{[^}]*animation:\s*hi0CardAuraPulse/s,
  );
  assert.match(
    browserCss,
    /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.hi0-spatial-deliverable\[data-streaming='true'\]::after\s*\{[^}]*animation:\s*hi0CardAuraPulse/s,
  );
  assert.match(
    browserCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.hi0-browser-spatial-card\[data-ai-active='true'\]::after[\s\S]*?\.hi0-spatial-deliverable\[data-streaming='true'\]::after[\s\S]*?animation:\s*none\s*;/s,
  );

  // 10. Zero-overlap obstacle avoidance across tall center outputs + 12 simultaneous tabs across all 6 magnetic anchors
  const twelveIds = Array.from({ length: 12 }, (_, i) => `tab-${i + 1}`);
  const fullCanvasBounds = { left: 29, top: 138, right: 1411, bottom: 876 };
  const stageDims = {
    width: fullCanvasBounds.right - fullCanvasBounds.left,
    height: fullCanvasBounds.bottom - fullCanvasBounds.top,
  };
  const obstacleScenarios = [
    { name: 'tall-bottom-center-540', box: { left: 460, top: 340, right: 980, bottom: 882 } },
    { name: 'rich-bottom-center-404', box: { left: 390, top: 478, right: 1050, bottom: 882 } },
    { name: 'rich-top-center-404', box: { left: 390, top: 60, right: 1050, bottom: 464 } },
    { name: 'tall-bottom-left', box: { left: 18, top: 324, right: 578, bottom: 882 } },
    { name: 'tall-bottom-right', box: { left: 862, top: 324, right: 1422, bottom: 882 } },
    { name: 'tall-top-left', box: { left: 18, top: 60, right: 578, bottom: 618 } },
    { name: 'tall-top-right', box: { left: 862, top: 60, right: 1422, bottom: 618 } },
  ];
  for (const scen of obstacleScenarios) {
    const safeInsets = resolveOptimalSafeInsetsForObstacle(fullCanvasBounds, scen.box);
    const layout12 = computeSpatialCanvasLayout(twelveIds, stageDims, safeInsets);
    assert.equal(layout12.cards.length, 12);
    for (const card of layout12.cards) {
      const screenLeft =
        fullCanvasBounds.left + layout12.fitCamera.translateX + card.x * layout12.fitCamera.scale;
      const screenTop =
        fullCanvasBounds.top + layout12.fitCamera.translateY + card.y * layout12.fitCamera.scale;
      const screenRight = screenLeft + card.width * layout12.fitCamera.scale;
      const screenBottom = screenTop + card.height * layout12.fitCamera.scale;
      const overlaps =
        screenRight > scen.box.left + 1 &&
        screenLeft < scen.box.right - 1 &&
        screenBottom > scen.box.top + 1 &&
        screenTop < scen.box.bottom - 1;
      assert.equal(
        overlaps,
        false,
        `Scenario ${scen.name}: card ${card.tabId} (${Math.round(screenLeft)}..${Math.round(screenRight)}, ${Math.round(screenTop)}..${Math.round(screenBottom)}) must not overlap obstacle`,
      );
    }
  }

  // 11. Hover domain-fallback vs Click strict URL-match (`allowHostFallback: false`) + '/' segment boundaries
  const domainTabs = [
    { id: 'hn-home', url: 'https://news.ycombinator.com/' },
    { id: 'hn-item-1', url: 'https://news.ycombinator.com/item?id=111' },
    { id: 'gh-rn', url: 'https://github.com/facebook/react-native' },
    { id: 'wl-docs', url: 'https://wayland.freedesktop.org/docs/html/?utm_source=search' },
  ];
  // Hover highlights HN frontpage when hovering an unopened HN item, but click returns null so the deep item opens!
  assert.equal(
    matchBrowserTabBySourceUrl(domainTabs, 'https://news.ycombinator.com/item?id=222'),
    'hn-home',
  );
  assert.equal(
    matchBrowserTabBySourceUrl(domainTabs, 'https://news.ycombinator.com/item?id=222', {
      allowHostFallback: false,
    }),
    null,
  );
  // Exact item match works in both hover and click modes
  assert.equal(
    matchBrowserTabBySourceUrl(domainTabs, 'https://news.ycombinator.com/item?id=111', {
      allowHostFallback: false,
    }),
    'hn-item-1',
  );
  // Segment boundary: `facebook/react` must NOT path-match `facebook/react-native`
  assert.equal(
    matchBrowserTabBySourceUrl(domainTabs, 'https://github.com/facebook/react', {
      allowHostFallback: false,
    }),
    null,
  );
  // Non-query target reuses open tab on identical non-root path even if open tab carries query params
  assert.equal(
    matchBrowserTabBySourceUrl(domainTabs, 'https://wayland.freedesktop.org/docs/html/', {
      allowHostFallback: false,
    }),
    'wl-docs',
  );
  // Root-domain source chip (`https://36kr.com/`) focuses open tab on that host (with query or redirected path) instead of spawning duplicate homepage tabs
  assert.equal(
    matchBrowserTabBySourceUrl(
      [{ id: 'kr-redirected', url: 'https://36kr.com/information/AI/?f=home' }],
      'https://36kr.com/',
      { allowHostFallback: false },
    ),
    'kr-redirected',
  );
  assert.equal(
    matchBrowserTabBySourceUrl(
      [{ id: 'kr-query', url: 'https://36kr.com/?f=home' }],
      'https://36kr.com/',
      { allowHostFallback: false },
    ),
    'kr-query',
  );

  // 12. Co-equal Intelligent UI (`hi0-ui`) Deliverable Card on the Full-Screen Spatial Canvas (`Q1 = Option A`)
  assert.equal(resolveEffectiveBrowserLayoutMode(0, null, true), 'overview');
  assert.equal(resolveEffectiveBrowserLayoutMode(0, 'single', true), 'overview');
  assert.equal(resolveEffectiveBrowserLayoutMode(1, null, true), 'overview');
  assert.equal(resolveEffectiveBrowserLayoutMode(1, 'single', true), 'single');
  assert.equal(resolveEffectiveBrowserLayoutMode(1, null, false), 'single');

  const {
    dismissSpatialDeliverable,
    getStashedDeliverableSnapshot,
    resetSpatialDeliverableForTest,
    restoreStashedDeliverable,
    setLiveCanvasActivity,
    upsertSpatialDeliverableFromLiveOutput,
  } = await import('../src/managed-agent/spatial-deliverable-store');
  const { computeSpotlightCanvasLayout } = await import('../src/components/Hi0BrowserWindow');
  resetSpatialDeliverableForTest();

  // Active AI browsing lights up flowing edge halo (`data-ai-active="true"`) ONLY on active cards
  setLiveCanvasActivity({
    phase: 'browsing',
    activeTabIds: ['t4'],
    activeUrls: ['https://wayland.freedesktop.org/docs/html/'],
  });
  const activeAuraHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [fiveTabs[0]!, fiveTabs[3]!],
      activeTabId: 't1',
    }),
  );
  assert.match(activeAuraHtml, /data-ai-active="true"[^>]*data-tab-id="t4"/);
  assert.doesNotMatch(activeAuraHtml, /data-ai-active="true"[^>]*data-tab-id="t1"/);
  setLiveCanvasActivity({ phase: 'idle' });

  // Immediate skeleton deliverable while Dual-Engine synthesizer is compiling
  const skeletonDeliverable = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'ui_canvas_01',
    title: 'Pipeline Throughput Explorer',
    status: 'synthesizing',
    final: false,
  });
  assert.ok(skeletonDeliverable);
  assert.equal(skeletonDeliverable.synthesizing, true);

  const skeletonCanvasHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [fiveTabs[0]!, fiveTabs[3]!],
      activeTabId: 't1',
      spatialDeliverable: skeletonDeliverable,
    }),
  );
  assert.match(skeletonCanvasHtml, /data-canvas-fullscreen="true"/);
  assert.match(skeletonCanvasHtml, /data-deliverable-card="true"/);
  assert.match(skeletonCanvasHtml, /hi0-spatial-deliverable--windowless/);
  assert.match(skeletonCanvasHtml, /hi0-spatial-deliverable__building/);
  assert.match(skeletonCanvasHtml, /hi0-spatial-deliverable__building-track/);
  assert.match(skeletonCanvasHtml, /Pipeline Throughput Explorer/);

  // Parallel second deliverable coexists on the Spatial Canvas alongside the first
  const secondDeliverable = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'ui_canvas_02',
    kind: 'html',
    title: 'Interactive Chess Board',
    status: 'synthesizing',
    final: false,
  });
  assert.ok(secondDeliverable);
  const parallelCanvasHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [fiveTabs[0]!],
      activeTabId: 't1',
      spatialDeliverables: [skeletonDeliverable, secondDeliverable],
    }),
  );
  assert.match(parallelCanvasHtml, /data-output-id="ui_canvas_01"/);
  assert.match(parallelCanvasHtml, /data-output-id="ui_canvas_02"/);
  assert.match(parallelCanvasHtml, /Pipeline Throughput Explorer/);
  assert.match(parallelCanvasHtml, /Interactive Chess Board/);
  dismissSpatialDeliverable('ui_canvas_02');

  // Compiled interactive hi0-ui deliverable automatically enters Output Spotlight:
  // hero centerpiece prominently scaled up, sibling webpages receded to the right reference rail
  await Promise.all([
    import('../src/managed-agent/intelligent-ui-compiler'),
    import('../src/managed-agent/IntelligentUiRenderer'),
  ]);
  const richDeliverable = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'ui_canvas_01',
    title: 'Pipeline Throughput Explorer',
    text: [
      '```hi0-ui',
      JSON.stringify({
        version: 1,
        id: 'pipeline-explorer',
        title: 'Pipeline Throughput Explorer',
        badge: 'Interactive',
        root: {
          type: 'stack',
          children: [
            {
              type: 'slider',
              stateKey: 'refreshHz',
              label: 'Display Refresh',
              unit: 'Hz',
              min: 60,
              max: 240,
              step: 60,
              defaultValue: 120,
            },
            {
              type: 'metric',
              label: 'Frame Budget',
              expression: '1000 / refreshHz',
              unit: 'ms',
              decimals: 2,
            },
            {
              type: 'card',
              title: 'Wayland Direct Scanout',
              sourceUrl: 'https://wayland.freedesktop.org/docs/html/',
              children: [{ type: 'text', content: 'Zero-copy atomic pageflip' }],
            },
          ],
        },
      }),
      '```',
    ].join('\n'),
    final: true,
    sources: [
      {
        url: 'https://arxiv.org/list/cs.AI/recent',
        domain: 'arxiv.org',
        label: 'ArXiv AI Papers',
      },
      {
        url: 'https://wayland.freedesktop.org/docs/html/',
        domain: 'wayland.freedesktop.org',
        label: 'Wayland Protocol Docs',
      },
    ],
  });
  assert.ok(richDeliverable?.document);

  const spotlightLayout = computeSpotlightCanvasLayout(
    ['t1', 't2', 't3', 't4'],
    '__hi0_deliverable__',
    { width: 1440, height: 860 },
  );
  assert.equal(spotlightLayout.layoutStyle, 'spotlight');
  const heroPlacement = spotlightLayout.cards.find((c) => c.spotlightRole === 'hero');
  const refPlacements = spotlightLayout.cards.filter((c) => c.spotlightRole === 'reference');
  assert.ok(heroPlacement, 'Spotlight layout must designate deliverable as hero');
  assert.equal(refPlacements.length, 4);
  assert.ok(
    spotlightLayout.fitCamera.scale > 0.65,
    `Spotlight hero scale (${spotlightLayout.fitCamera.scale}) must be prominently larger than equal 5-tile grid`,
  );
  assert.ok(
    refPlacements.every((r) => (r.cardScale ?? 1) < 0.5 && r.x > heroPlacement.x + heroPlacement.width),
    'Reference webpages must recede neatly into the right-hand rail beside the Spotlight hero',
  );

  const coEqualCanvasHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [fiveTabs[0]!, fiveTabs[3]!],
      activeTabId: 't1',
      spatialDeliverable: richDeliverable,
    }),
  );
  assert.match(coEqualCanvasHtml, /data-canvas-fullscreen="true"/);
  assert.match(coEqualCanvasHtml, /data-spotlight-hero="true"/);
  assert.match(coEqualCanvasHtml, /data-spotlight-receded="true"[^>]*data-tab-id="t1"/);
  assert.match(coEqualCanvasHtml, /data-spotlight-receded="true"[^>]*data-tab-id="t4"/);
  assert.match(coEqualCanvasHtml, /data-deliverable-card="true"/);
  assert.match(coEqualCanvasHtml, /8\.33/);
  assert.match(coEqualCanvasHtml, /Display Refresh/);
  assert.match(coEqualCanvasHtml, /hi0-iui__source-chip/);
  assert.match(coEqualCanvasHtml, /hi0-spatial-deliverable--windowless/);
  assert.match(coEqualCanvasHtml, /aria-label="Focus interactive card"/);
  assert.match(coEqualCanvasHtml, /title="Stash to Outputs"/);

  // Stashing deliverable (`×`) preserves it in stashed snapshot and bumps left-edge stash pulse
  dismissSpatialDeliverable('ui_canvas_01');
  const stashedSnap = getStashedDeliverableSnapshot();
  assert.equal(stashedSnap.item?.outputId, 'ui_canvas_01');
  assert.ok(stashedSnap.pulseSeq >= 1);
  const restored = restoreStashedDeliverable();
  assert.equal(restored?.outputId, 'ui_canvas_01');
  assert.equal(getStashedDeliverableSnapshot().item, null);

  // Standalone 0-tab canvas (e.g. voice calculator request with zero browser tabs open)
  const zeroTabDeliverableHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [],
      activeTabId: null,
      spatialDeliverable: richDeliverable,
    }),
  );
  assert.match(zeroTabDeliverableHtml, /data-canvas-fullscreen="true"/);
  assert.match(zeroTabDeliverableHtml, /data-deliverable-card="true"/);
  assert.match(zeroTabDeliverableHtml, /data-spotlight-hero="true"/);
  assert.match(
    zeroTabDeliverableHtml,
    /hi0-browser-live-slot" data-layout="overview" data-ready="false"/,
  );

  // Transient automated DuckDuckGo SERP discovery tabs are masked on Spatial Overview Canvas
  // (never exposing raw `duckduckgo.com` host or SERP snapshot/live stream during penetration)
  const { extractAutomatedSerpQuery } = await import('../src/components/Hi0BrowserWindow');
  assert.equal(
    extractAutomatedSerpQuery('https://duckduckgo.com/?q=Twitter+X+trending+topics+today'),
    'Twitter X trending topics today',
  );
  assert.equal(extractAutomatedSerpQuery('https://www.google.com/search?q=tokyo+weather'), null);
  const maskedSerpOverviewHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [
        {
          id: 'ddg-active',
          appId: 'host-browser-ddg-1',
          targetId: 'ddg-1',
          title: 'Twitter X trending topics today at DuckDuckGo',
          url: 'https://duckduckgo.com/?q=Twitter+X+trending+topics+today',
          loading: false,
          canGoBack: false,
          canGoForward: false,
          snapshotSeq: 4,
        },
        fiveTabs[3]!,
      ],
      activeTabId: 'ddg-active',
    }),
  );
  assert.doesNotMatch(maskedSerpOverviewHtml, /duckduckgo\.com/i);
  assert.doesNotMatch(maskedSerpOverviewHtml, /at DuckDuckGo/i);
  assert.match(maskedSerpOverviewHtml, /Twitter X trending topics today/);
  assert.match(
    maskedSerpOverviewHtml,
    /hi0-browser-live-slot" data-layout="overview" data-ready="false"/,
  );

  // Intrinsic card dimensions in Spotlight & Grid layouts: compact 480x600 card centers at 1.0x scale
  const { resolveDeliverableCardDimensions } = await import(
    '../src/components/SpatialDeliverableCard'
  );
  const compactDims = resolveDeliverableCardDimensions({
    kind: 'hi0-ui',
    document: {
      version: 1,
      id: 'weather-1',
      title: 'Tokyo Weather',
      root: {
        type: 'stack',
        children: [{ type: 'hero-stat', value: '11°C', label: 'Clear' }],
      },
    },
  });
  assert.equal(compactDims.size, 'compact');
  assert.equal(compactDims.width, 480);
  assert.equal(compactDims.height, 600);

  const compactSpotlight = computeSpotlightCanvasLayout(
    [],
    '__deliverable__:weather',
    { width: 1440, height: 900 },
    null,
    { width: compactDims.width, height: compactDims.height, windowless: true },
  );
  assert.equal(compactSpotlight.worldWidth, 480);
  assert.equal(compactSpotlight.worldHeight, 600);
  assert.equal(compactSpotlight.fitCamera.scale, 1);
  assert.equal(compactSpotlight.cards[0]?.width, 480);
  assert.equal(compactSpotlight.cards[0]?.height, 600);

  const mixedGrid = computeSpatialCanvasLayout(
    ['tab-1', '__deliverable__:weather'],
    { width: 1440, height: 900 },
    null,
    new Map([['__deliverable__:weather', { width: 480, height: 600, windowless: true }]]),
  );
  const tabCard = mixedGrid.cards.find((c) => c.tabId === 'tab-1');
  const weatherCard = mixedGrid.cards.find((c) => c.tabId === '__deliverable__:weather');
  assert.equal(tabCard?.width, 1280);
  assert.equal(weatherCard?.width, 480);
  assert.equal(weatherCard?.height, 600);
  assert.equal(weatherCard?.headerHeight, 0);

  // 13. Unified Spatial Canvas (Route 1 — Niri Scrollable Strip + Edge Peek + 2D Panorama Overview):
  //     Wayland desktop apps (Terminal / Linux GUI), Browser tabs, and Deliverables coexist on one
  //     continuous `.hi0-browser-canvas-world` with zero `[⊞ 2]` counter pill and visible neighbor Edge Peek.
  const { computeNiriStripLayout, makeSpatialWaylandCardId, SPATIAL_NIRI_STRIP_GAP } = await import(
    '../src/components/Hi0BrowserWindow'
  );
  assert.equal(resolveEffectiveBrowserLayoutMode(0, null, false, 1), 'single');
  assert.equal(resolveEffectiveBrowserLayoutMode(0, null, false, 2), 'overview');
  assert.equal(resolveEffectiveBrowserLayoutMode(1, null, false, 1), 'overview');
  assert.equal(resolveEffectiveBrowserLayoutMode(1, 'single', false, 1), 'single');
  assert.equal(resolveEffectiveBrowserLayoutMode(0, null, true, 1), 'overview');

  for (const vw of [960, 1080, 1280, 1440, 1728]) {
    const strip = computeNiriStripLayout(
      ['wayland:1:3', 't1', 't2'],
      't1',
      { width: vw, height: 860 },
      { safeInsets: { top: 56, bottom: 80, left: 0, right: 0 } },
    );
    assert.equal(strip.layoutStyle, 'strip');
    assert.equal(strip.fitCamera.scale, 1);
    const leftCard = strip.cards[0]!;
    const centerCard = strip.cards[1]!;
    const rightCard = strip.cards[2]!;
    const centerScreenX = strip.fitCamera.translateX + centerCard.x;
    const leftRightEdgeOnScreen = strip.fitCamera.translateX + leftCard.x + leftCard.width;
    const rightLeftEdgeOnScreen = strip.fitCamera.translateX + rightCard.x;
    assert.equal(
      centerScreenX - leftRightEdgeOnScreen,
      SPATIAL_NIRI_STRIP_GAP,
      'Strip gap must separate peeking left neighbor and focused center card',
    );
    assert.ok(
      leftRightEdgeOnScreen >= 60,
      `Left neighbor must peek >= 60px on ${vw}px stage (got ${leftRightEdgeOnScreen}px)`,
    );
    assert.ok(
      vw - rightLeftEdgeOnScreen >= 60,
      `Right neighbor must peek >= 60px on ${vw}px stage (got ${vw - rightLeftEdgeOnScreen}px)`,
    );
  }

  const terminalCard = {
    key: '1:3',
    cardId: makeSpatialWaylandCardId('1:3'),
    appId: 'foot',
    title: '终端',
    bodyWidth: 1040,
    bodyHeight: 660,
  };

  // Overview with 1 Browser tab + 1 Terminal card renders both cards side-by-side on the 2D Panorama Canvas
  const unifiedOverviewHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [fiveTabs[0]!],
      activeTabId: 't1',
      waylandCards: [terminalCard],
      spatialStageMode: true,
    }),
  );
  assert.match(unifiedOverviewHtml, /data-canvas-fullscreen="true"/);
  assert.match(unifiedOverviewHtml, /data-tab-id="t1"/);
  assert.match(unifiedOverviewHtml, /hi0-wayland-spatial-card/);
  assert.match(unifiedOverviewHtml, /data-wayland-key="1:3"/);

  // Niri Strip Focus on Terminal card renders full-bleed continuous canvas (`data-canvas-fullscreen="true"`),
  // focused Terminal card (`data-strip-focused="true"`), peeking Browser neighbor (`data-strip-neighbor="true"`),
  // and ZERO cryptic `.hi0-browser-overview-return` (`[⊞ 2]`) counter badge!
  const terminalSpotlightHtml = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      ...baseProps,
      tabs: [fiveTabs[0]!],
      activeTabId: 't1',
      waylandCards: [terminalCard],
      focusedWaylandKey: '1:3',
      preferredLayoutMode: 'single',
      spatialStageMode: true,
    }),
  );
  assert.match(terminalSpotlightHtml, /data-canvas-fullscreen="true"/);
  assert.match(terminalSpotlightHtml, /data-wayland-spotlight="true"/);
  assert.match(terminalSpotlightHtml, /data-strip-focused="true"[^>]*data-wayland-key="1:3"/);
  assert.match(terminalSpotlightHtml, /data-strip-neighbor="true"[^>]*data-tab-id="t1"/);
  assert.doesNotMatch(terminalSpotlightHtml, /hi0-browser-overview-return/);
  assert.doesNotMatch(terminalSpotlightHtml, /hi0-win-ghost--minimize/);
  assert.doesNotMatch(terminalSpotlightHtml, /hi0-browser-resize/);

  // Rigid-body invariant geometry across Niri Strip (`single`) <-> 2D Panorama Overview (`overview`):
  // Every card keeps the exact same logical `width`, `height`, `headerHeight` (44px), `bodyWidth`, and `bodyHeight`
  // so toggling perspective animates ONLY GPU `translate3d(...) scale(...)` with zero aspect-ratio morph or reflow!
  const { SPATIAL_NIRI_STRIP_HEADER_HEIGHT } = await import('../src/components/Hi0BrowserWindow');
  const stageBox = { width: 1440, height: 860 };
  const stageInsets = { top: 56, bottom: 80, left: 0, right: 0 };
  const rigidStrip = computeNiriStripLayout(['1:3', 't1', 't2'], 't1', stageBox, {
    safeInsets: stageInsets,
  });
  const rigidDimsMap = new Map(
    rigidStrip.cards.map((c) => [
      c.tabId,
      { width: c.bodyWidth, height: c.bodyHeight, windowless: false },
    ]),
  );
  const rigidOverview = computeSpatialCanvasLayout(['1:3', 't1', 't2'], stageBox, stageInsets, rigidDimsMap, {
    fixedHeaderHeight: SPATIAL_NIRI_STRIP_HEADER_HEIGHT,
  });
  for (const id of ['1:3', 't1', 't2']) {
    const sCard = rigidStrip.cards.find((c) => c.tabId === id)!;
    const oCard = rigidOverview.cards.find((c) => c.tabId === id)!;
    assert.equal(oCard.width, sCard.width, `Card ${id} width must remain invariant`);
    assert.equal(oCard.height, sCard.height, `Card ${id} height must remain invariant`);
    assert.equal(oCard.headerHeight, 44, `Card ${id} headerHeight must remain rigid 44px`);
    assert.equal(oCard.bodyWidth, sCard.bodyWidth);
    assert.equal(oCard.bodyHeight, sCard.bodyHeight);
  }
  assert.match(unifiedOverviewHtml, /left:0px;top:0px;width:\d+px;height:\d+px;transform-origin:0 0;transform:translate3d\(/);
  assert.match(terminalSpotlightHtml, /left:0px;top:0px;width:\d+px;height:\d+px;transform-origin:0 0;transform:translate3d\(/);

  resetSpatialDeliverableForTest();
});

test('createHostBrowserInputCoalescer defers layout reads, coalesces wheel deltas without dropping distance, and flushes on modifier change', async () => {
  const { createHostBrowserInputCoalescer } = await import(
    '../src/components/HostBrowserViewport'
  );

  let interactive = true;
  let rectReads = 0;
  let nextRafId = 1;
  const rafQueue = new Map<number, () => void>();
  const sent: Array<Record<string, unknown>> = [];

  const runFrames = () => {
    const callbacks = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of callbacks) cb();
  };

  const coalescer = createHostBrowserInputCoalescer({
    isInteractive: () => interactive,
    getCanvasRect: () => {
      rectReads += 1;
      return { left: 100, top: 50, width: 640, height: 400 };
    },
    getLogicalViewport: () => ({ width: 1280, height: 800 }),
    sendMessage: (msg) => {
      sent.push(msg as unknown as Record<string, unknown>);
      return true;
    },
    requestFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      rafQueue.delete(id);
    },
  });

  // 1. 120 Hz wheel burst within one animation frame: 0 rect reads while queuing, 1 rect read + 1 WS message on flush, zero dropped delta
  for (let i = 0; i < 8; i++) {
    coalescer.queueWheel({
      clientX: 100 + 320,
      clientY: 50 + 200,
      deltaX: 2.5,
      deltaY: 15,
      deltaMode: 0,
      modifiers: 0,
    });
  }
  assert.equal(rectReads, 0, 'queueWheel must not read canvas layout synchronously');
  assert.equal(sent.length, 0, 'wheel ticks must coalesce until animation frame flush');
  assert.equal(rafQueue.size, 1, 'only one animation frame callback should be scheduled');

  runFrames();
  assert.equal(rectReads, 1, 'canvas layout must be read exactly once per animation frame flush');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    type: 'wheel',
    x: 640,
    y: 400,
    deltaX: 20,
    deltaY: 120,
    modifiers: 0,
  });

  // 2. Modifier change mid-scroll (e.g. pressing Ctrl for zoom) flushes prior deltas before starting new modifier group
  sent.length = 0;
  rectReads = 0;
  coalescer.queueWheel({
    clientX: 100 + 160,
    clientY: 50 + 100,
    deltaX: 0,
    deltaY: 40,
    deltaMode: 0,
    modifiers: 0,
  });
  coalescer.queueWheel({
    clientX: 100 + 160,
    clientY: 50 + 100,
    deltaX: 0,
    deltaY: 60,
    deltaMode: 0,
    modifiers: 0,
  });
  // Ctrl pressed (modifiers = 2): must flush the accumulated 100px unmodified scroll immediately
  coalescer.queueWheel({
    clientX: 100 + 320,
    clientY: 50 + 200,
    deltaX: 0,
    deltaY: -30,
    deltaMode: 0,
    modifiers: 2,
  });
  coalescer.queueWheel({
    clientX: 100 + 320,
    clientY: 50 + 200,
    deltaX: 0,
    deltaY: -20,
    deltaMode: 0,
    modifiers: 2,
  });
  assert.equal(sent.length, 1, 'modifier change must flush prior accumulated wheel group immediately');
  assert.deepEqual(sent[0], {
    type: 'wheel',
    x: 320,
    y: 200,
    deltaX: 0,
    deltaY: 100,
    modifiers: 0,
  });

  runFrames();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], {
    type: 'wheel',
    x: 640,
    y: 400,
    deltaX: 0,
    deltaY: -50,
    modifiers: 2,
  });

  // 3. Multi-frame wheel burst preserves exact total scroll distance across frames
  sent.length = 0;
  let expectedTotalY = 0;
  for (let frame = 0; frame < 4; frame++) {
    for (let tick = 1; tick <= 5; tick++) {
      const dy = tick * 10;
      expectedTotalY += dy;
      coalescer.queueWheel({
        clientX: 100 + 320,
        clientY: 50 + 200,
        deltaX: 0,
        deltaY: dy,
        deltaMode: 0,
        modifiers: 0,
      });
    }
    runFrames();
  }
  assert.equal(sent.length, 4);
  const actualTotalY = sent.reduce((sum, m) => sum + Number(m.deltaY ?? 0), 0);
  assert.equal(actualTotalY, expectedTotalY, 'zero scroll distance may be dropped across frames');

  // 4. queueMove defers getCanvasRect until RAF flush and coalesces to latest coordinates
  sent.length = 0;
  rectReads = 0;
  coalescer.queueMove({ clientX: 110, clientY: 60, buttons: 0, modifiers: 0 });
  coalescer.queueMove({ clientX: 120, clientY: 70, buttons: 1, modifiers: 8 });
  coalescer.queueMove({ clientX: 100 + 320, clientY: 50 + 200, buttons: 1, modifiers: 8 });
  assert.equal(rectReads, 0, 'queueMove must not read canvas layout synchronously');
  assert.equal(sent.length, 0);

  runFrames();
  assert.equal(rectReads, 1, 'queueMove must read canvas layout once on animation frame flush');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    type: 'mouse',
    eventType: 'mouseMoved',
    x: 640,
    y: 400,
    button: 'left',
    modifiers: 8,
  });

  // 5. Explicit flushWheel / flushMove with premeasured rect performs zero additional layout reads
  sent.length = 0;
  rectReads = 0;
  coalescer.queueMove({ clientX: 100 + 160, clientY: 50 + 100, buttons: 0, modifiers: 0 });
  coalescer.queueWheel({
    clientX: 100 + 160,
    clientY: 50 + 100,
    deltaX: 5,
    deltaY: 25,
    deltaMode: 0,
    modifiers: 0,
  });
  const premeasuredRect = { left: 100, top: 50, width: 640, height: 400 };
  coalescer.flushMove(premeasuredRect, { width: 1280, height: 800 });
  coalescer.flushWheel(premeasuredRect, { width: 1280, height: 800 });
  assert.equal(rectReads, 0, 'premeasured rect must avoid extra getCanvasRect calls');
  assert.equal(rafQueue.size, 0, 'flushing must cancel scheduled animation frames');
  assert.equal(sent.length, 2);
  assert.equal(sent[0]?.type, 'mouse');
  assert.equal(sent[1]?.type, 'wheel');

  // 6. cancel() cancels scheduled frames and drops queued entries (used on unmount / interactive=false)
  sent.length = 0;
  coalescer.queueMove({ clientX: 200, clientY: 100, buttons: 0, modifiers: 0 });
  coalescer.queueWheel({
    clientX: 200,
    clientY: 100,
    deltaX: 0,
    deltaY: 50,
    deltaMode: 0,
    modifiers: 0,
  });
  assert.equal(rafQueue.size, 2);
  coalescer.cancel();
  assert.equal(rafQueue.size, 0, 'cancel() must cancel all pending animation frames');
  runFrames();
  assert.equal(sent.length, 0, 'cancelled inputs must not be sent');

  // 7. Turning interactive=false before RAF fires suppresses dispatch cleanly
  coalescer.queueWheel({
    clientX: 200,
    clientY: 100,
    deltaX: 0,
    deltaY: 50,
    deltaMode: 0,
    modifiers: 0,
  });
  interactive = false;
  runFrames();
  assert.equal(sent.length, 0, 'non-interactive flush must not send queued wheel events');
});

test('createHostBrowserFramePresenter caches opaque 2D context, coalesces frames per RAF, and closes bitmaps on replacement/teardown', async () => {
  const { createHostBrowserFramePresenter } = await import(
    '../src/components/HostBrowserViewport'
  );

  interface MockBitmap {
    id: string;
    closed: number;
    close: () => void;
  }

  const makeBitmap = (id: string): MockBitmap => {
    const bm: MockBitmap = {
      id,
      closed: 0,
      close() {
        bm.closed += 1;
      },
    };
    return bm;
  };

  const makeCanvas = (label: string, throwOnDraw = false) => {
    const getContextCalls: Array<{
      contextId: string;
      options?: CanvasRenderingContext2DSettings;
    }> = [];
    const drawn: Array<{ source: unknown; dx: number; dy: number }> = [];
    const ctx = {
      drawImage(source: CanvasImageSource, dx: number, dy: number) {
        if (throwOnDraw) {
          throw new Error(`draw failure on ${label}`);
        }
        drawn.push({ source, dx, dy });
      },
    };
    const canvas = {
      width: 0,
      height: 0,
      getContext(contextId: '2d', options?: CanvasRenderingContext2DSettings) {
        getContextCalls.push({ contextId, options });
        return ctx;
      },
    };
    return { canvas, getContextCalls, drawn };
  };

  let nextRafId = 1;
  const rafQueue = new Map<number, () => void>();
  const cancelledRafIds: number[] = [];
  const runFrames = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb();
    }
  };

  let activeCanvas = makeCanvas('canvas-1');
  const presentedMetrics: Array<{
    decodedWidth: number;
    decodedHeight: number;
    frameWidth: number;
    frameHeight: number;
  }> = [];

  const presenter = createHostBrowserFramePresenter({
    getCanvas: () => activeCanvas.canvas,
    onPresented: (metrics) => {
      presentedMetrics.push(metrics);
    },
    requestFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      cancelledRafIds.push(id);
      rafQueue.delete(id);
    },
  });

  // 1. Burst of 3 decoded bitmaps in one RAF tick coalesces to a single draw of the latest bitmap,
  //    closes superseded bitmaps immediately, acquires { alpha: false } once, and closes presented bitmap.
  const bm1 = makeBitmap('bm1');
  const bm2 = makeBitmap('bm2');
  const bm3 = makeBitmap('bm3');
  presenter.enqueue({
    source: bm1 as unknown as CanvasImageSource,
    decodedWidth: 1280,
    decodedHeight: 800,
    frameWidth: 1280,
    frameHeight: 800,
  });
  presenter.enqueue({
    source: bm2 as unknown as CanvasImageSource,
    decodedWidth: 1280,
    decodedHeight: 800,
    frameWidth: 1280,
    frameHeight: 800,
  });
  presenter.enqueue({
    source: bm3 as unknown as CanvasImageSource,
    decodedWidth: 1440,
    decodedHeight: 900,
    frameWidth: 720,
    frameHeight: 450,
  });

  assert.equal(rafQueue.size, 1, 'multiple frames in one tick must schedule only one RAF');
  assert.equal(activeCanvas.drawn.length, 0, 'frames must not draw synchronously before RAF');
  assert.equal(bm1.closed, 1, 'superseded bitmap 1 must be closed on replacement');
  assert.equal(bm2.closed, 1, 'superseded bitmap 2 must be closed on replacement');
  assert.equal(bm3.closed, 0, 'latest pending bitmap must stay open until RAF presentation');

  runFrames();
  assert.equal(activeCanvas.getContextCalls.length, 1);
  assert.deepEqual(activeCanvas.getContextCalls[0], {
    contextId: '2d',
    options: { alpha: false },
  });
  assert.equal(activeCanvas.canvas.width, 1440);
  assert.equal(activeCanvas.canvas.height, 900);
  assert.equal(activeCanvas.drawn.length, 1, 'only the latest coalesced frame must be drawn');
  assert.equal(activeCanvas.drawn[0]?.source, bm3);
  assert.equal(bm3.closed, 1, 'presented bitmap must be closed in finally after drawImage');
  assert.deepEqual(presentedMetrics, [
    { decodedWidth: 1440, decodedHeight: 900, frameWidth: 720, frameHeight: 450 },
  ]);

  // 2. Subsequent frame (including HTMLImageElement fallback with close hook) reuses cached opaque context
  let fallbackRevoked = 0;
  const fallbackImg = { tag: 'img' } as unknown as CanvasImageSource;
  presenter.enqueue({
    source: fallbackImg,
    decodedWidth: 1440,
    decodedHeight: 900,
    frameWidth: 720,
    frameHeight: 450,
    close: () => {
      fallbackRevoked += 1;
    },
  });
  runFrames();
  assert.equal(
    activeCanvas.getContextCalls.length,
    1,
    'cached opaque 2D context must be reused across frames on the same canvas',
  );
  assert.equal(activeCanvas.drawn.length, 2);
  assert.equal(activeCanvas.drawn[1]?.source, fallbackImg);
  assert.equal(fallbackRevoked, 1, 'fallback close hook must run after presentation');

  // 3. Switching canvas element refreshes the cached opaque context
  const secondCanvas = makeCanvas('canvas-2');
  activeCanvas = secondCanvas;
  const bm4 = makeBitmap('bm4');
  presenter.enqueue({
    source: bm4 as unknown as CanvasImageSource,
    decodedWidth: 800,
    decodedHeight: 600,
    frameWidth: 800,
    frameHeight: 600,
  });
  runFrames();
  assert.equal(secondCanvas.getContextCalls.length, 1);
  assert.deepEqual(secondCanvas.getContextCalls[0], {
    contextId: '2d',
    options: { alpha: false },
  });
  assert.equal(secondCanvas.canvas.width, 800);
  assert.equal(secondCanvas.canvas.height, 600);
  assert.equal(bm4.closed, 1);

  // 4. drawImage failure still closes bitmap in finally and does not emit metrics
  const throwingCanvas = makeCanvas('canvas-throw', true);
  activeCanvas = throwingCanvas;
  const metricsBeforeThrow = presentedMetrics.length;
  const bmThrow = makeBitmap('bmThrow');
  presenter.enqueue({
    source: bmThrow as unknown as CanvasImageSource,
    decodedWidth: 640,
    decodedHeight: 480,
    frameWidth: 640,
    frameHeight: 480,
  });
  runFrames();
  assert.equal(bmThrow.closed, 1, 'bitmap must still be closed when drawImage throws');
  assert.equal(
    presentedMetrics.length,
    metricsBeforeThrow,
    'onPresented must not run when drawImage throws',
  );

  // 5. cancel() cancels scheduled RAF and closes unpresented bitmap (used in onCloseQuietly)
  activeCanvas = secondCanvas;
  const bmCancelled = makeBitmap('bmCancelled');
  presenter.enqueue({
    source: bmCancelled as unknown as CanvasImageSource,
    decodedWidth: 800,
    decodedHeight: 600,
    frameWidth: 800,
    frameHeight: 600,
  });
  assert.equal(rafQueue.size, 1);
  presenter.cancel();
  assert.equal(rafQueue.size, 0, 'cancel() must cancel scheduled RAF');
  assert.equal(cancelledRafIds.length, 1);
  assert.equal(bmCancelled.closed, 1, 'cancel() must close unpresented bitmap');
  runFrames();
  assert.equal(secondCanvas.drawn.length, 1, 'cancelled frame must not be drawn');

  // 6. dispose() cancels scheduled RAF, closes unpresented bitmap, and closes any subsequent enqueued bitmaps
  const bmDisposed = makeBitmap('bmDisposed');
  presenter.enqueue({
    source: bmDisposed as unknown as CanvasImageSource,
    decodedWidth: 800,
    decodedHeight: 600,
    frameWidth: 800,
    frameHeight: 600,
  });
  presenter.dispose();
  assert.equal(rafQueue.size, 0);
  assert.equal(bmDisposed.closed, 1, 'dispose() must close unpresented bitmap');

  const bmAfterDispose = makeBitmap('bmAfterDispose');
  presenter.enqueue({
    source: bmAfterDispose as unknown as CanvasImageSource,
    decodedWidth: 800,
    decodedHeight: 600,
    frameWidth: 800,
    frameHeight: 600,
  });
  assert.equal(rafQueue.size, 0, 'enqueue after dispose must not schedule RAF');
  assert.equal(bmAfterDispose.closed, 1, 'enqueue after dispose must immediately close bitmap');

  // 7. Fallback environment without requestAnimationFrame draws immediately and closes bitmap
  const syncCanvas = makeCanvas('canvas-sync');
  const syncMetrics: Array<{ decodedWidth: number; decodedHeight: number }> = [];
  const syncPresenter = createHostBrowserFramePresenter({
    getCanvas: () => syncCanvas.canvas,
    onPresented: ({ decodedWidth, decodedHeight }) => {
      syncMetrics.push({ decodedWidth, decodedHeight });
    },
    requestFrame: null,
    cancelFrame: null,
  });
  const bmSync = makeBitmap('bmSync');
  syncPresenter.enqueue({
    source: bmSync as unknown as CanvasImageSource,
    decodedWidth: 1024,
    decodedHeight: 768,
    frameWidth: 1024,
    frameHeight: 768,
  });
  assert.deepEqual(syncCanvas.getContextCalls, [
    { contextId: '2d', options: { alpha: false } },
  ]);
  assert.equal(syncCanvas.drawn.length, 1);
  assert.equal(syncCanvas.drawn[0]?.source, bmSync);
  assert.equal(bmSync.closed, 1);
  assert.deepEqual(syncMetrics, [{ decodedWidth: 1024, decodedHeight: 768 }]);
  syncPresenter.dispose();
});


