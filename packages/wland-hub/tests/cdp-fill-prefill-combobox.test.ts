import test from 'node:test';
import assert from 'node:assert/strict';
import { InputArbiter } from '../src/arbiter.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import {
  CDP_POST_ACTION_SETTLE_EXPRESSION,
  PAGE_SUMMARY_EXPRESSION,
  SCROLL_REF_INTO_VIEW_EXPRESSION,
  VISUAL_POINT_GROUND_EXPRESSION,
} from '../src/runtime/cdp-dom-engine.js';
import { CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION } from '../src/ui-commitment-guard.js';

interface FakeInputOpts {
  tagName?: string;
  attrs?: Record<string, string>;
  value?: string;
  isConnected?: boolean;
  shadowActiveElement?: Record<string, unknown>;
}

function makeFakeElement(opts: FakeInputOpts = {}) {
  const attrs = opts.attrs ?? {};
  const dispatched: string[] = [];
  const el: Record<string, unknown> = {
    isConnected: opts.isConnected ?? true,
    tagName: (opts.tagName ?? 'INPUT').toUpperCase(),
    id: attrs.id ?? '',
    type: attrs.type ?? 'text',
    value: opts.value ?? 'existing',
    innerText: '',
    textContent: '',
    getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({ left: 20, top: 20, width: 200, height: 32, right: 220, bottom: 52 }),
    contains: () => false,
    dispatchEvent: (ev: { type: string }) => {
      dispatched.push(ev.type);
      return true;
    },
    ...(opts.shadowActiveElement ? { shadowRoot: { activeElement: opts.shadowActiveElement } } : {}),
  };
  return { el, dispatched };
}

function runScrollRefInProcess(
  el: Record<string, unknown>,
  opts: { url?: string; title?: string; hit?: Record<string, unknown> | null } = {},
) {
  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: opts.url ?? 'https://example.com/form' },
    __hi0Refs: { s1: { n1: el } },
    getComputedStyle: () => ({ opacity: '1', pointerEvents: 'auto' }),
    scrollBy: () => {},
  };
  const fakeDocument = {
    title: opts.title ?? 'Checkout Form',
    getElementById: () => null,
    querySelector: () => null,
    elementFromPoint: () => (opts.hit !== undefined ? opts.hit : el),
  };
  const fn = new Function(
    'window',
    'document',
    'requestAnimationFrame',
    'CSS',
    `return (${SCROLL_REF_INTO_VIEW_EXPRESSION});`,
  )(
    fakeWindow,
    fakeDocument,
    (cb: () => void) => cb(),
    { escape: (s: string) => s },
  ) as (snapId: string, nodeId: string, expectedRole: string, expectedName: string) => Promise<Record<string, unknown> | null>;

  return fn;
}

test('SCROLL_REF_INTO_VIEW_EXPRESSION classifies combobox capability, secret status, url, and title', async () => {
  const nonComboboxCases: Array<{ label: string; attrs: Record<string, string> }> = [
    { label: 'plain text input', attrs: { type: 'text' } },
    { label: 'plain search input', attrs: { type: 'search' } },
    { label: 'bare searchbox role', attrs: { type: 'search', role: 'searchbox' } },
    { label: 'aria-autocomplete=none', attrs: { type: 'text', 'aria-autocomplete': 'none' } },
  ];

  for (const tc of nonComboboxCases) {
    const { el } = makeFakeElement({ attrs: tc.attrs });
    const run = runScrollRefInProcess(el, { url: 'https://example.com/search', title: 'Search Page' });
    const res = await run('s1', 'n1', '', '');
    assert.ok(res, `Expected non-null result for ${tc.label}`);
    assert.equal(res.isCombobox, false, `Expected isCombobox=false for ${tc.label}`);
    assert.equal(res.hitProtected, false, `Expected hitProtected=false for ${tc.label}`);
    assert.equal(res.url, 'https://example.com/search');
    assert.equal(res.title, 'Search Page');
  }

  const comboboxCases: Array<{ label: string; attrs: Record<string, string> }> = [
    { label: 'role=combobox', attrs: { type: 'text', role: 'combobox' } },
    { label: 'aria-autocomplete=list', attrs: { type: 'text', 'aria-autocomplete': 'list' } },
    { label: 'aria-autocomplete=both', attrs: { type: 'text', 'aria-autocomplete': 'both' } },
    { label: 'aria-controls', attrs: { type: 'text', 'aria-controls': 'suggestions-list' } },
    { label: 'aria-owns', attrs: { type: 'text', 'aria-owns': 'suggestions-list' } },
    { label: 'aria-haspopup=listbox', attrs: { type: 'text', 'aria-haspopup': 'listbox' } },
    { label: 'list attribute', attrs: { type: 'text', list: 'city-datalist' } },
  ];

  for (const tc of comboboxCases) {
    const { el } = makeFakeElement({ attrs: tc.attrs });
    const run = runScrollRefInProcess(el);
    const res = await run('s1', 'n1', '', '');
    assert.ok(res, `Expected non-null result for ${tc.label}`);
    assert.equal(res.isCombobox, true, `Expected isCombobox=true for ${tc.label}`);
  }

  // Secret field detection on hit / target element
  const { el: pwEl } = makeFakeElement({ attrs: { type: 'password', name: 'pwd' } });
  const pwRes = await runScrollRefInProcess(pwEl)('s1', 'n1', '', '');
  assert.equal(pwRes?.hitProtected, true);

  const { el: ccEl } = makeFakeElement({ attrs: { type: 'text', autocomplete: 'cc-number' } });
  const ccRes = await runScrollRefInProcess(ccEl)('s1', 'n1', '', '');
  assert.equal(ccRes?.hitProtected, true);

  // Detached element still returns null (STALE_REF)
  const { el: detachedEl } = makeFakeElement({ isConnected: false });
  const detachedRes = await runScrollRefInProcess(detachedEl)('s1', 'n1', '', '');
  assert.equal(detachedRes, null);

  // Offscreen element still invokes scrollIntoView
  let offscreenScrolled = 0;
  const { el: offscreenEl } = makeFakeElement({ attrs: { type: 'text' } });
  offscreenEl.getBoundingClientRect = () =>
    offscreenScrolled > 0
      ? { left: 20, top: 20, width: 200, height: 32, right: 220, bottom: 52 }
      : { left: 20, top: 1200, width: 200, height: 32, right: 220, bottom: 1232 };
  offscreenEl.scrollIntoView = () => {
    offscreenScrolled += 1;
  };
  const offscreenRes = await runScrollRefInProcess(offscreenEl)('s1', 'n1', '', '');
  assert.equal(offscreenScrolled, 1);
  assert.equal(offscreenRes?.inViewport, true);
});

test('CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION atomically clears unprotected fields and blocks secrets without mutation', () => {
  const runExpr = (activeElement: Record<string, unknown> | null) => {
    const fakeDocument = { activeElement };
    class FakeEvent {
      type: string;
      bubbles: boolean;
      constructor(type: string, init?: { bubbles?: boolean }) {
        this.type = type;
        this.bubbles = Boolean(init?.bubbles);
      }
    }
    return new Function('document', 'Event', `return (${CHECK_SECRET_AND_CLEAR_ACTIVE_FIELD_EXPRESSION})();`)(
      fakeDocument,
      FakeEvent,
    ) as { protected: boolean; kind?: string };
  };

  // Unprotected input: cleared and dispatches input event
  const normal = makeFakeElement({ attrs: { type: 'search', name: 'q' }, value: 'old query' });
  const normalRes = runExpr(normal.el);
  assert.equal(normalRes.protected, false);
  assert.equal(normal.el.value, '');
  assert.deepEqual(normal.dispatched, ['input']);

  // Password input: blocked without mutating value or dispatching events
  const pw = makeFakeElement({ attrs: { type: 'password', name: 'pass' }, value: 'supersecret' });
  const pwRes = runExpr(pw.el);
  assert.equal(pwRes.protected, true);
  assert.equal(pwRes.kind, 'password');
  assert.equal(pw.el.value, 'supersecret');
  assert.deepEqual(pw.dispatched, []);

  // Credit card input: blocked without mutating value
  const cc = makeFakeElement({ attrs: { type: 'text', autocomplete: 'cc-number' }, value: '4111' });
  const ccRes = runExpr(cc.el);
  assert.equal(ccRes.protected, true);
  assert.equal(ccRes.kind, 'payment_card');
  assert.equal(cc.el.value, '4111');
  assert.deepEqual(cc.dispatched, []);

  // Open shadow root containing a password input: blocked without mutating value
  const shadowPw = makeFakeElement({ attrs: { type: 'password', id: 'shadow-pw' }, value: 'shadow-secret' });
  const shadowHost = makeFakeElement({ tagName: 'CUSTOM-AUTH', shadowActiveElement: shadowPw.el });
  const shadowRes = runExpr(shadowHost.el);
  assert.equal(shadowRes.protected, true);
  assert.equal(shadowRes.kind, 'password');
  assert.equal(shadowPw.el.value, 'shadow-secret');
  assert.deepEqual(shadowPw.dispatched, []);
});

test('ui_act(fill) folds pre-fill checks for ref fills, preserves coordinate-only fills, and narrows combobox settle', async () => {
  const arbiter = new InputArbiter();
  const evalLog: string[] = [];
  const cdpMethods: string[] = [];
  let scrollOverride: Record<string, unknown> | null = null;
  let activeCheckReturn: Record<string, unknown> = { protected: false };
  let afterPage = { url: 'https://example.com/search', title: 'Search', width: 1280, height: 800 };

  const mockVm = {
    cdpTargets: async () => [{ id: 't1', type: 'page', title: 'Search', url: 'https://example.com/search' }],
    cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
      cdpMethods.push(method);
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        evalLog.push(expr);

        // SCROLL_REF_INTO_VIEW_EXPRESSION
        if (expr.includes('scrollIntoView')) {
          const val = scrollOverride ?? {
            x: 120,
            y: 80,
            inViewport: true,
            hitMatches: true,
            viewport: { width: 1280, height: 800 },
            isCombobox: false,
            hitProtected: false,
            url: 'https://example.com/search',
            title: 'Search',
          };
          return { ok: true, targetId: 't1', result: { result: { value: val } } as T };
        }

        // OBSERVE_EXPRESSION
        if (expr.includes('window.__hi0Refs') && expr.includes('deepQueryAllWithOffsets')) {
          return {
            ok: true,
            targetId: 't1',
            result: {
              result: {
                value: {
                  url: 'https://example.com/search',
                  title: 'Search',
                  textSample: 'Search form',
                  viewport: { width: 1280, height: 800 },
                  nodes: [
                    {
                      nodeId: 'n1',
                      tag: 'input',
                      role: 'searchbox',
                      name: 'Search docs',
                      inputType: 'search',
                      inViewport: true,
                      x: 120,
                      y: 80,
                      width: 240,
                      height: 36,
                    },
                    {
                      nodeId: 'n2',
                      tag: 'input',
                      role: 'textbox',
                      name: 'City autocomplete',
                      inputType: 'text',
                      inViewport: true,
                      x: 120,
                      y: 140,
                      width: 240,
                      height: 36,
                    },
                    {
                      nodeId: 'n3',
                      tag: 'label',
                      role: 'label',
                      name: 'Enter secret',
                      inViewport: true,
                      x: 120,
                      y: 200,
                      width: 140,
                      height: 24,
                    },
                  ],
                },
              },
            } as T,
          };
        }

        // Atomic active-element check + clear
        if (expr.includes('classifyDomSecretElement') && expr.includes('document.activeElement') && expr.includes("new Event('input'")) {
          return { ok: true, targetId: 't1', result: { result: { value: activeCheckReturn } } as T };
        }

        // Coordinate secret check
        if (expr.includes('classifyDomSecretElement') && expr.includes('elementFromPoint')) {
          return { ok: true, targetId: 't1', result: { result: { value: { protected: false } } } as T };
        }

        // PAGE_SUMMARY_EXPRESSION or CDP_POST_ACTION_SETTLE_EXPRESSION
        return { ok: true, targetId: 't1', result: { result: { value: afterPage } } as T };
      }
      return { ok: true, targetId: 't1', result: {} as T };
    },
  };

  const runtime = createMcpRuntime({ arbiter, vm: mockVm as never });
  try {
    const obs = await runtime.executeTool('ui_observe', { channel: 'cdp', targetId: 't1' });
    assert.equal(obs.ok, true);
    const nodes = (obs.data as { nodes: Array<{ ref: string; name: string }> }).nodes;
    const searchRef = nodes[0].ref;
    const comboRef = nodes[1].ref;
    const labelRef = nodes[2].ref;

    // 1. Ref-based non-submit fill on standard <input type="search">: skips PAGE_SUMMARY, skips coord secret check,
    //    uses single atomic check+clear, and skips CDP_POST_ACTION_SETTLE_EXPRESSION
    evalLog.length = 0;
    cdpMethods.length = 0;
    afterPage = { url: 'https://example.com/search?q=hi0', title: 'Search Results', width: 1280, height: 800 };
    const fillSearch = await runtime.executeTool('ui_act', {
      action: 'fill',
      ref: searchRef,
      text: 'hi0',
    });
    assert.equal(fillSearch.ok, true);
    assert.deepEqual(fillSearch.delta, { settled: true });
    assert.equal(
      evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)),
      false,
      'Expected PAGE_SUMMARY_EXPRESSION to be skipped for ref-based fill',
    );
    assert.equal(
      evalLog.some((e) => e.includes('document.elementFromPoint')),
      false,
      'Expected separate coordinate secret check to be skipped for ref-based fill',
    );
    assert.equal(
      evalLog.filter((e) => e.includes('document.activeElement') && e.includes("new Event('input'")).length,
      1,
      'Expected single atomic active-element secret check + clear evaluation',
    );
    assert.equal(
      evalLog.some((e) => e.includes(CDP_POST_ACTION_SETTLE_EXPRESSION)),
      false,
      'Expected CDP_POST_ACTION_SETTLE_EXPRESSION to be skipped for non-submit standard search fill',
    );
    assert.ok(cdpMethods.includes('Input.insertText'));

    // 1b. Ref-based submit fill on standard <input type="search"> runs CDP_POST_ACTION_SETTLE_EXPRESSION(false)
    evalLog.length = 0;
    cdpMethods.length = 0;
    const fillSearchSubmit = await runtime.executeTool('ui_act', {
      action: 'fill',
      ref: searchRef,
      text: 'hi0',
      submit: true,
    });
    assert.equal(fillSearchSubmit.ok, true);
    assert.equal(fillSearchSubmit.delta?.urlChanged, 'https://example.com/search?q=hi0');
    assert.equal(fillSearchSubmit.delta?.titleChanged, 'Search Results');
    assert.equal(
      evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)),
      false,
      'Expected PAGE_SUMMARY_EXPRESSION to be skipped for ref-based submit fill',
    );
    assert.ok(
      evalLog.some((e) => e === `(${CDP_POST_ACTION_SETTLE_EXPRESSION})(false)`),
      'Expected CDP_POST_ACTION_SETTLE_EXPRESSION(false) for submit search fill',
    );

    // 2. Ref-based fill on combobox input invokes CDP_POST_ACTION_SETTLE_EXPRESSION(true)
    evalLog.length = 0;
    scrollOverride = {
      x: 120,
      y: 140,
      inViewport: true,
      hitMatches: true,
      viewport: { width: 1280, height: 800 },
      isCombobox: true,
      hitProtected: false,
      url: 'https://example.com/search',
      title: 'Search',
    };
    const fillCombo = await runtime.executeTool('ui_act', {
      action: 'fill',
      ref: comboRef,
      text: 'San',
    });
    assert.equal(fillCombo.ok, true);
    assert.ok(
      evalLog.some((e) => e === `(${CDP_POST_ACTION_SETTLE_EXPRESSION})(true)`),
      'Expected CDP_POST_ACTION_SETTLE_EXPRESSION(true) for combobox input',
    );

    // 3. Coordinate-only non-submit fill skips PAGE_SUMMARY and settle while preserving coordinate secret check
    evalLog.length = 0;
    scrollOverride = null;
    const fillCoords = await runtime.executeTool('ui_act', {
      action: 'fill',
      channel: 'cdp',
      targetId: 't1',
      x: 120,
      y: 80,
      text: 'hello',
    });
    assert.equal(fillCoords.ok, true);
    assert.equal(
      evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)),
      false,
      'Expected PAGE_SUMMARY_EXPRESSION to be skipped for non-submit coordinate-only fill',
    );
    assert.ok(
      evalLog.some((e) => e.includes('document.elementFromPoint')),
      'Expected coordinate secret check for coordinate-only fill',
    );
    assert.equal(
      evalLog.some((e) => e.includes(CDP_POST_ACTION_SETTLE_EXPRESSION)),
      false,
      'Expected CDP_POST_ACTION_SETTLE_EXPRESSION to be skipped for non-submit coordinate-only fill',
    );

    // 3b. Coordinate-only submit fill without hostBrowser cache preserves PAGE_SUMMARY and settle(false)
    evalLog.length = 0;
    const fillCoordsSubmit = await runtime.executeTool('ui_act', {
      action: 'fill',
      channel: 'cdp',
      targetId: 't1',
      x: 120,
      y: 80,
      text: 'hello',
      submit: true,
    });
    assert.equal(fillCoordsSubmit.ok, true);
    assert.ok(
      evalLog.some((e) => e.includes(PAGE_SUMMARY_EXPRESSION)),
      'Expected PAGE_SUMMARY_EXPRESSION for coordinate-only submit fill without cached tab summary',
    );
    assert.ok(
      evalLog.some((e) => e === `(${CDP_POST_ACTION_SETTLE_EXPRESSION})(false)`),
      'Expected CDP_POST_ACTION_SETTLE_EXPRESSION(false) for coordinate-only submit fill',
    );

    // 4. Pre-click secret protection via hitProtected blocks BEFORE click or insertText
    cdpMethods.length = 0;
    scrollOverride = {
      x: 120,
      y: 80,
      inViewport: true,
      hitMatches: true,
      viewport: { width: 1280, height: 800 },
      isCombobox: false,
      hitProtected: true,
      url: 'https://example.com/search',
      title: 'Search',
    };
    const blockedPreClick = await runtime.executeTool('ui_act', {
      action: 'fill',
      ref: searchRef,
      text: 'secret123',
    });
    assert.equal(blockedPreClick.ok, false);
    assert.equal(blockedPreClick.error?.code, 'ACTION_BLOCKED');
    assert.equal(cdpMethods.includes('Input.dispatchMouseEvent'), false);
    assert.equal(cdpMethods.includes('Input.insertText'), false);

    // 5. Post-click label -> password focus redirect blocks via atomic check without insertText
    cdpMethods.length = 0;
    scrollOverride = {
      x: 120,
      y: 200,
      inViewport: true,
      hitMatches: true,
      viewport: { width: 1280, height: 800 },
      isCombobox: false,
      hitProtected: false,
      url: 'https://example.com/search',
      title: 'Search',
    };
    activeCheckReturn = { protected: true, kind: 'password', label: 'Password' };
    const blockedPostClick = await runtime.executeTool('ui_act', {
      action: 'fill',
      ref: labelRef,
      text: 'secret123',
    });
    assert.equal(blockedPostClick.ok, false);
    assert.equal(blockedPostClick.error?.code, 'ACTION_BLOCKED');
    assert.equal(cdpMethods.includes('Input.insertText'), false);
    activeCheckReturn = { protected: false };

    // 6. Detached ref returns STALE_REF with reobserve_first before any click or input
    cdpMethods.length = 0;
    scrollOverride = null;
    // Override Runtime.evaluate for detached ref by temporarily wrapping cdpCommand
    const origCdp = mockVm.cdpCommand;
    mockVm.cdpCommand = async <T = unknown>(method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('scrollIntoView')) {
        cdpMethods.push(method);
        return { ok: true, targetId: 't1', result: { result: { value: null } } as T };
      }
      return origCdp<T>(method, params);
    };
    const staleDetached = await runtime.executeTool('ui_act', {
      action: 'fill',
      ref: searchRef,
      text: 'abc',
    });
    assert.equal(staleDetached.ok, false);
    assert.equal(staleDetached.error?.code, 'STALE_REF');
    assert.equal(staleDetached.disposition?.retry, 'reobserve_first');
    assert.equal(cdpMethods.includes('Input.dispatchMouseEvent'), false);
    assert.equal(cdpMethods.includes('Input.insertText'), false);
    mockVm.cdpCommand = origCdp;
  } finally {
    runtime.close();
  }
});

test('VISUAL_POINT_GROUND_EXPRESSION bundles url, title, viewport, and hitProtected on control, canvas, and miss paths', () => {
  const runGround = (
    hitFn: (x: number, y: number) => Record<string, unknown> | null,
    opts: { url?: string; title?: string; width?: number; height?: number } = {},
  ) => {
    const fakeWindow = {
      innerWidth: opts.width ?? 1280,
      innerHeight: opts.height ?? 800,
      location: { href: opts.url ?? 'https://example.com/checkout' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
    const fakeDocument = {
      title: opts.title ?? 'Checkout',
      elementFromPoint: (x: number, y: number) => hitFn(x, y),
    };
    return new Function('window', 'document', `return (${VISUAL_POINT_GROUND_EXPRESSION});`)(
      fakeWindow,
      fakeDocument,
    ) as (rawX: number, rawY: number, snapRadius?: number) => Record<string, unknown>;
  };

  const makeGroundEl = (opts: {
    tagName: string;
    attrs?: Record<string, string>;
    rect?: { left: number; top: number; width: number; height: number };
    closestCtrl?: Record<string, unknown> | null;
    text?: string;
  }) => {
    const attrs = opts.attrs ?? {};
    const rect = opts.rect ?? { left: 100, top: 80, width: 160, height: 36 };
    const el: Record<string, unknown> = {
      tagName: opts.tagName.toUpperCase(),
      type: attrs.type ?? '',
      innerText: opts.text ?? '',
      textContent: opts.text ?? '',
      getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
      getBoundingClientRect: () => ({
        ...rect,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
      }),
      closest: (sel: string) => {
        if (sel === 'input') {
          return opts.tagName.toUpperCase() === 'INPUT' ? el : null;
        }
        if (opts.closestCtrl !== undefined) return opts.closestCtrl;
        return ['BUTTON', 'INPUT', 'A', 'TEXTAREA', 'SELECT'].includes(opts.tagName.toUpperCase())
          ? el
          : null;
      },
    };
    return el;
  };

  // 1. Standard control hit
  const btn = makeGroundEl({ tagName: 'button', text: 'Submit' });
  const btnRes = runGround(() => btn)(180, 98, 12);
  assert.equal(btnRes.kind, 'control');
  assert.equal(btnRes.inside, true);
  assert.equal(btnRes.hitProtected, false);
  assert.equal(btnRes.protectedSecret, undefined);
  assert.equal(btnRes.url, 'https://example.com/checkout');
  assert.equal(btnRes.title, 'Checkout');
  assert.deepEqual(btnRes.viewport, { width: 1280, height: 800 });

  // 2. Password control hit
  const pw = makeGroundEl({ tagName: 'input', attrs: { type: 'password', name: 'pwd' } });
  const pwRes = runGround(() => pw)(180, 98, 12);
  assert.equal(pwRes.kind, 'control');
  assert.equal(pwRes.hitProtected, true);
  assert.equal(pwRes.protectedSecret, true);
  assert.equal(pwRes.url, 'https://example.com/checkout');
  assert.deepEqual(pwRes.viewport, { width: 1280, height: 800 });

  // 3. Oversized (> 480px) password input -> kind: 'miss' but hitProtected: true
  const widePw = makeGroundEl({
    tagName: 'input',
    attrs: { type: 'password', name: 'wide_password' },
    rect: { left: 20, top: 80, width: 640, height: 44 },
  });
  const widePwRes = runGround(() => widePw)(300, 100, 12);
  assert.equal(widePwRes.kind, 'miss');
  assert.equal(widePwRes.hitProtected, true);
  assert.equal(widePwRes.url, 'https://example.com/checkout');
  assert.equal(widePwRes.title, 'Checkout');
  assert.deepEqual(widePwRes.viewport, { width: 1280, height: 800 });

  // 4. Oversized (> 180px tall) payment-card input -> kind: 'miss' with hitProtected: true
  const tallCc = makeGroundEl({
    tagName: 'input',
    attrs: { type: 'text', autocomplete: 'cc-number' },
    rect: { left: 20, top: 80, width: 320, height: 220 },
  });
  const tallCcRes = runGround(() => tallCc)(100, 150, 0);
  assert.equal(tallCcRes.kind, 'miss');
  assert.equal(tallCcRes.hitProtected, true);
  assert.deepEqual(tallCcRes.viewport, { width: 1280, height: 800 });

  // 5. Canvas hit -> kind: 'canvas' with metadata and hitProtected: false
  const canvas = makeGroundEl({ tagName: 'canvas', closestCtrl: null });
  const canvasRes = runGround(() => canvas)(200, 200, 12);
  assert.equal(canvasRes.kind, 'canvas');
  assert.equal(canvasRes.inside, true);
  assert.equal(canvasRes.hitProtected, false);
  assert.equal(canvasRes.url, 'https://example.com/checkout');
  assert.equal(canvasRes.title, 'Checkout');
  assert.deepEqual(canvasRes.viewport, { width: 1280, height: 800 });

  // 6. Miss on empty space -> kind: 'miss' with metadata and hitProtected: false
  const missRes = runGround(() => null)(50, 50, 12);
  assert.equal(missRes.kind, 'miss');
  assert.equal(missRes.hitProtected, false);
  assert.equal(missRes.url, 'https://example.com/checkout');
  assert.equal(missRes.title, 'Checkout');
  assert.deepEqual(missRes.viewport, { width: 1280, height: 800 });

  // 7. Snap-radius hit (inside: false) -> bundles metadata and hitProtected
  const snappedRes = runGround((x, y) => (x === 112 && y === 100 ? pw : null))(100, 100, 12);
  assert.equal(snappedRes.kind, 'control');
  assert.equal(snappedRes.inside, false);
  assert.equal(snappedRes.hitProtected, true);
  assert.equal(snappedRes.protectedSecret, true);
  assert.equal(snappedRes.url, 'https://example.com/checkout');
  assert.deepEqual(snappedRes.viewport, { width: 1280, height: 800 });
});
