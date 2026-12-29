import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { injectArtifactRuntime } from '../src/artifacts/artifact-runtime-client.js';

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

class FakeElement {
  nodeType = 1;
  tagName: string;
  id = '';
  hidden = false;
  textContent = '';
  innerText = '';
  parentElement: FakeElement | null = null;
  children: FakeElement[] = [];
  childNodes: Array<FakeElement | { nodeType: 3; nodeValue: string }> = [];
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(ev: FakeEvent) => void>>();
  rect: Rect;
  isConnected = true;

  constructor(tag: string, rect: Partial<Rect> = {}, text = '') {
    this.tagName = tag.toUpperCase();
    const left = rect.left ?? 0;
    const top = rect.top ?? 0;
    const width = rect.width ?? 100;
    const height = rect.height ?? 32;
    this.rect = {
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
    };
    if (text) {
      this.textContent = text;
      this.innerText = text;
      this.childNodes.push({ nodeType: 3, nodeValue: text });
    }
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    this.childNodes.push(child);
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
  }

  getBoundingClientRect(): Rect {
    return { ...this.rect };
  }

  scrollIntoView(): void {
    // no-op in harness
  }

  contains(other: FakeElement | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    const attrMatch = /^\[([^=\]]+)(?:=["']([^"']*)["'])?\]$/.exec(selector.trim());
    if (!attrMatch) return null;
    const [, attrName, attrVal] = attrMatch;
    let cur: FakeElement | null = this;
    while (cur) {
      const val = cur.getAttribute(attrName!);
      if (val !== null && (attrVal === undefined || val === attrVal)) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (selector === '*') {
          results.push(child);
        } else if (selector.startsWith('#')) {
          if (child.id === selector.slice(1)) results.push(child);
        } else if (selector === 'canvas') {
          if (child.tagName === 'CANVAS') results.push(child);
        } else if (selector.startsWith('[') && selector.endsWith(']')) {
          if (child.closest(selector) === child) results.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  addEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchClick(): void {
    const ev = createFakeEvent('click', { target: this });
    for (const fn of this.listeners.get('click') ?? []) {
      fn(ev);
    }
  }
}

interface FakeEvent {
  type: string;
  key?: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  button?: number;
  clientX?: number;
  clientY?: number;
  target?: FakeElement | null;
  data?: unknown;
  defaultPrevented: boolean;
  stopped: boolean;
  immediateStopped: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
  stopImmediatePropagation: () => void;
}

function createFakeEvent(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
  const ev: FakeEvent = {
    type,
    key: init.key,
    shiftKey: Boolean(init.shiftKey),
    ctrlKey: Boolean(init.ctrlKey),
    metaKey: Boolean(init.metaKey),
    altKey: Boolean(init.altKey),
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    target: init.target ?? null,
    data: init.data,
    defaultPrevented: false,
    stopped: false,
    immediateStopped: false,
    preventDefault() {
      ev.defaultPrevented = true;
    },
    stopPropagation() {
      ev.stopped = true;
    },
    stopImmediatePropagation() {
      ev.immediateStopped = true;
    },
  };
  return ev;
}

function createRuntimeHarness() {
  const documentElement = new FakeElement('html', { left: 0, top: 0, width: 800, height: 600 });
  const head = new FakeElement('head', { left: 0, top: 0, width: 0, height: 0 });
  const body = new FakeElement('body', { left: 0, top: 0, width: 800, height: 600 });
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  const heading = new FakeElement('h1', { left: 24, top: 20, width: 260, height: 36 }, 'Dashboard');
  heading.setAttribute('id', 'title');
  const primaryBtn = new FakeElement('button', { left: 24, top: 80, width: 120, height: 36 }, 'Save');
  primaryBtn.setAttribute('id', 'save-btn');
  const hiddenEl = new FakeElement('div', { left: 24, top: 140, width: 100, height: 30 }, 'Hidden');
  hiddenEl.style.display = 'none';
  const card = new FakeElement('section', { left: 24, top: 150, width: 320, height: 140 }, 'Summary card');
  card.setAttribute('id', 'summary-card');
  body.appendChild(heading);
  body.appendChild(primaryBtn);
  body.appendChild(hiddenEl);
  body.appendChild(card);

  const postedMessages: unknown[] = [];
  const windowListeners = new Map<string, Array<{ fn: (ev: FakeEvent) => void; capture: boolean }>>();

  const documentObj = {
    readyState: 'complete',
    documentElement,
    head,
    body,
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    querySelectorAll(selector: string) {
      return documentElement.querySelectorAll(selector);
    },
    elementFromPoint(x: number, y: number): FakeElement | null {
      const candidates = [primaryBtn, heading, card, body];
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          return el;
        }
      }
      return body;
    },
    addEventListener() {},
  };

  const windowObj: Record<string, unknown> = {
    innerWidth: 800,
    innerHeight: 600,
    document: documentObj,
    parent: {
      postMessage(msg: unknown) {
        postedMessages.push(msg);
      },
    },
    addEventListener(type: string, fn: (ev: FakeEvent) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = windowListeners.get(type) ?? [];
      list.push({ fn, capture });
      windowListeners.set(type, list);
    },
    getComputedStyle(el: FakeElement) {
      return {
        display: el.style.display || 'block',
        visibility: el.style.visibility || 'visible',
        opacity: el.style.opacity || '1',
        position: el.style.position || 'static',
      };
    },
    setTimeout(fn: () => void) {
      return fn;
    },
    requestAnimationFrame() {
      return 1;
    },
  };

  const dispatchWindowEvent = (type: string, init: Partial<FakeEvent> = {}): FakeEvent => {
    const ev = createFakeEvent(type, init);
    const list = windowListeners.get(type) ?? [];
    for (const entry of list.filter((item) => item.capture)) {
      if (ev.immediateStopped) break;
      entry.fn(ev);
    }
    if (!ev.stopped && !ev.immediateStopped) {
      for (const entry of list.filter((item) => !item.capture)) {
        if (ev.immediateStopped) break;
        entry.fn(ev);
      }
    }
    return ev;
  };

  const injectedHtml = injectArtifactRuntime('<html><head></head><body></body></html>', {
    artifactId: 'art-kb-1',
    version: 3,
    apiBase: 'http://127.0.0.1:43123',
    pageToken: 'test-token',
    capabilities: {},
    theme: 'dark',
  });
  const match = /<script data-hi0-runtime="1">([\s\S]*?)<\/script>/.exec(injectedHtml);
  assert.ok(match?.[1], 'injectArtifactRuntime should emit runtime script');
  const code = match[1];

  const sandbox = {
    window: windowObj,
    document: documentObj,
    CSS: { escape: (s: string) => s },
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Date,
    JSON,
    Promise,
    Set,
    Map,
    Error,
    TypeError,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: windowObj.setTimeout,
    requestAnimationFrame: windowObj.requestAnimationFrame,
    EventSource: undefined,
    fetch: undefined,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  const getStatusEl = () =>
    documentElement.querySelectorAll('[data-hi0-annotate-status="1"]')[0] ?? null;
  const getHighlightEl = () =>
    documentElement.querySelectorAll('[data-hi0-annotate-highlight="1"]')[0] ?? null;
  const getRegionToggleBtn = () =>
    documentElement.querySelectorAll('[data-hi0-annotate-region-toggle="1"]')[0] ?? null;

  return {
    postedMessages,
    dispatchWindowEvent,
    getStatusEl,
    getHighlightEl,
    getRegionToggleBtn,
    elements: { heading, primaryBtn, card, hiddenEl },
  };
}

test('keyboard annotation mode highlights first visible target, traverses with Tab/Arrows, and pins with Enter', () => {
  const h = createRuntimeHarness();
  h.postedMessages.length = 0;

  // Enter annotate mode
  h.dispatchWindowEvent('message', { data: { type: 'hi0-annotate-mode', active: true } });

  const statusEl = h.getStatusEl();
  const highlightEl = h.getHighlightEl();
  assert.ok(statusEl, 'in-iframe role=status live region should exist');
  assert.equal(statusEl.getAttribute('role'), 'status');
  assert.equal(statusEl.getAttribute('data-hi0-annotate-ui'), '1');
  assert.match(statusEl.textContent, /Dashboard/);
  assert.ok(highlightEl, 'high-contrast highlight box should exist');
  assert.equal(highlightEl.style.display, 'block');
  assert.equal(highlightEl.style.left, '24px');
  assert.equal(highlightEl.style.top, '20px');

  // Tab moves to Save button (skipping hidden element)
  const tabEv = h.dispatchWindowEvent('keydown', { key: 'Tab' });
  assert.equal(tabEv.defaultPrevented, true);
  assert.match(statusEl.textContent, /Save/);
  assert.equal(highlightEl.style.top, '80px');

  // ArrowDown moves to Summary card
  h.dispatchWindowEvent('keydown', { key: 'ArrowDown' });
  assert.match(statusEl.textContent, /Summary card/);

  // Shift+Tab moves back to Save button
  h.dispatchWindowEvent('keydown', { key: 'Tab', shiftKey: true });
  assert.match(statusEl.textContent, /Save/);

  // Enter pins Save button and exits annotate mode
  h.dispatchWindowEvent('keydown', { key: 'Enter' });
  const picked = h.postedMessages.find(
    (m) => (m as { type?: string }).type === 'hi0-artifact-anchor-picked',
  ) as { anchor?: { selector?: string; quote?: string } } | undefined;
  assert.ok(picked, 'Enter should post hi0-artifact-anchor-picked');
  assert.equal(picked.anchor?.selector, '#save-btn');
  assert.equal(picked.anchor?.quote, 'Save');
  assert.equal(highlightEl.style.display, 'none');
});

test('non-drag region picking works via keyboard R + arrows + Enter and via two single clicks', () => {
  const h = createRuntimeHarness();
  h.postedMessages.length = 0;

  // 1. Keyboard region flow: R -> Enter (corner 1) -> Shift+ArrowRight/Down -> Enter (corner 2)
  h.dispatchWindowEvent('message', { data: { type: 'hi0-annotate-mode', active: true } });
  h.dispatchWindowEvent('keydown', { key: 'r' });
  const regionBtn = h.getRegionToggleBtn();
  assert.ok(regionBtn);
  assert.equal(regionBtn.getAttribute('aria-pressed'), 'true');

  h.dispatchWindowEvent('keydown', { key: 'Enter' });
  h.dispatchWindowEvent('keydown', { key: 'ArrowRight', shiftKey: true });
  h.dispatchWindowEvent('keydown', { key: 'ArrowDown', shiftKey: true });
  h.dispatchWindowEvent('keydown', { key: ' ' });

  const kbRegion = h.postedMessages.find(
    (m) => (m as { type?: string }).type === 'hi0-artifact-anchor-picked',
  ) as { anchor?: { w?: number; h?: number } } | undefined;
  assert.ok(kbRegion?.anchor);
  assert.equal(kbRegion.anchor.w, 40);
  assert.equal(kbRegion.anchor.h, 40);

  // 2. Two single-click region flow via the single-click region toggle control
  h.postedMessages.length = 0;
  h.dispatchWindowEvent('message', { data: { type: 'hi0-annotate-mode', active: true } });
  regionBtn.dispatchClick();
  assert.equal(regionBtn.getAttribute('aria-pressed'), 'true');

  // Click 1 at (40, 50)
  h.dispatchWindowEvent('pointerdown', { clientX: 40, clientY: 50, button: 0 });
  h.dispatchWindowEvent('pointerup', { clientX: 40, clientY: 50, button: 0 });
  assert.equal(h.postedMessages.length, 0, 'first corner click should not finish pick yet');

  // Click 2 at (180, 130)
  h.dispatchWindowEvent('pointerdown', { clientX: 180, clientY: 130, button: 0 });
  h.dispatchWindowEvent('pointerup', { clientX: 180, clientY: 130, button: 0 });

  const clickRegion = h.postedMessages.find(
    (m) => (m as { type?: string }).type === 'hi0-artifact-anchor-picked',
  ) as { anchor?: { x?: number; y?: number; w?: number; h?: number } } | undefined;
  assert.ok(clickRegion?.anchor);
  assert.equal(clickRegion.anchor.x, 40);
  assert.equal(clickRegion.anchor.y, 50);
  assert.equal(clickRegion.anchor.w, 140);
  assert.equal(clickRegion.anchor.h, 80);
});

test('Escape exits annotation mode cleanly and pointer drag remains intact', () => {
  const h = createRuntimeHarness();
  h.postedMessages.length = 0;

  // Escape exits cleanly
  h.dispatchWindowEvent('message', { data: { type: 'hi0-annotate-mode', active: true } });
  h.dispatchWindowEvent('keydown', { key: 'Escape' });
  const exited = h.postedMessages.find(
    (m) => (m as { type?: string }).type === 'hi0-artifact-annotate-exited',
  );
  assert.ok(exited, 'Escape should post hi0-artifact-annotate-exited');

  // Existing pointer drag >= 12px still captures a box
  h.postedMessages.length = 0;
  h.dispatchWindowEvent('message', { data: { type: 'hi0-annotate-mode', active: true } });
  h.dispatchWindowEvent('pointerdown', { clientX: 30, clientY: 30, button: 0 });
  h.dispatchWindowEvent('pointerup', { clientX: 130, clientY: 90, button: 0 });
  const dragged = h.postedMessages.find(
    (m) => (m as { type?: string }).type === 'hi0-artifact-anchor-picked',
  ) as { anchor?: { x?: number; y?: number; w?: number; h?: number } } | undefined;
  assert.ok(dragged?.anchor);
  assert.equal(dragged.anchor.x, 30);
  assert.equal(dragged.anchor.y, 30);
  assert.equal(dragged.anchor.w, 100);
  assert.equal(dragged.anchor.h, 60);
});
