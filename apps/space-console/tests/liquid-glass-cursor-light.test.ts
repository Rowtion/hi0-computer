import assert from 'node:assert/strict';
import test from 'node:test';
import type { GlassLens, GlassView } from '../src/components/liquid-glass/engine';

type Listener = (event: unknown) => void;

class MockEventTarget {
  private listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Record<string, unknown> = {}) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function createMock2dContext(canvas: MockCanvas) {
  return {
    canvas,
    globalCompositeOperation: 'source-over',
    imageSmoothingEnabled: true,
    fillStyle: '',
    clearRect: () => {},
    fillRect: () => {},
    drawImage: () => {},
    setTransform: () => {},
    translate: () => {},
    save: () => {},
    restore: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray([255, 255, 255, 255]) }),
  };
}

function createMockWebGL2Context(uniformCalls: Map<string, number[]>) {
  let nextTexId = 1;
  let nextLocId = 1;
  const locNames = new Map<number, string>();

  const base: Record<string, unknown> = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    CLAMP_TO_EDGE: 0x812f,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    TEXTURE3: 0x84c3,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    FRAMEBUFFER: 0x8d40,
    COLOR_ATTACHMENT0: 0x8ce0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLES: 0x0004,
    SCISSOR_TEST: 0x0c11,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    createShader: () => ({}),
    createProgram: () => ({}),
    createBuffer: () => ({}),
    createVertexArray: () => ({}),
    createFramebuffer: () => ({}),
    createTexture: () => ({ id: nextTexId++ }),
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    getAttribLocation: () => 0,
    checkFramebufferStatus: () => 0x8cd5,
    getUniformLocation: (_program: unknown, name: string) => {
      const id = nextLocId++;
      locNames.set(id, name);
      return id;
    },
    uniform1f: (loc: number, v0: number) => {
      const name = locNames.get(loc);
      if (name) uniformCalls.set(name, [v0]);
    },
    uniform2f: (loc: number, v0: number, v1: number) => {
      const name = locNames.get(loc);
      if (name) uniformCalls.set(name, [v0, v1]);
    },
    uniform3f: (loc: number, v0: number, v1: number, v2: number) => {
      const name = locNames.get(loc);
      if (name) uniformCalls.set(name, [v0, v1, v2]);
    },
    uniform4f: (loc: number, v0: number, v1: number, v2: number, v3: number) => {
      const name = locNames.get(loc);
      if (name) uniformCalls.set(name, [v0, v1, v2, v3]);
    },
    getError: () => 0,
  };

  return new Proxy(base, {
    get(target, prop) {
      if (typeof prop === 'string' && prop in target) return target[prop];
      return () => {};
    },
  });
}

class MockCanvas extends MockEventTarget {
  width = 0;
  height = 0;
  style: Record<string, string> = {};
  parentElement: MockElement | null = null;
  private ctx2d: ReturnType<typeof createMock2dContext>;
  private gl: ReturnType<typeof createMockWebGL2Context>;

  constructor(gl: ReturnType<typeof createMockWebGL2Context>) {
    super();
    this.gl = gl;
    this.ctx2d = createMock2dContext(this);
  }

  getContext(type: string) {
    if (type === 'webgl2') return this.gl;
    if (type === '2d') return this.ctx2d;
    return null;
  }

  getBoundingClientRect() {
    return { left: 100, top: 100, right: 340, bottom: 260, width: 240, height: 160 };
  }
}

class MockElement extends MockEventTarget {
  style: Record<string, string> = {};
  offsetWidth = 240;
  offsetHeight = 160;
  contains() {
    return false;
  }
  matches() {
    return false;
  }
  appendChild() {}
  remove() {}
  closest() {
    return null;
  }
}

function setupBrowserHarness() {
  let nowMs = 1000;
  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  let rafSchedules = 0;
  const uniformCalls = new Map<string, number[]>();
  const gl = createMockWebGL2Context(uniformCalls);

  const windowTarget = new MockEventTarget();
  const docElTarget = new MockElement();
  const bodyTarget = new MockElement();

  const mockWindow = Object.assign(windowTarget, {
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });

  const mockDocument = {
    documentElement: docElTarget,
    body: bodyTarget,
    activeElement: null,
    createElement: (tag: string) => {
      if (tag === 'canvas') return new MockCanvas(gl);
      return new MockElement();
    },
  };

  class MockMutationObserver {
    observe() {}
    disconnect() {}
  }

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    performanceNow: performance.now.bind(performance),
    Element: globalThis.Element,
    Node: globalThis.Node,
    getComputedStyle: globalThis.getComputedStyle,
  };

  Object.defineProperty(globalThis, 'window', { value: mockWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: mockDocument, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'MutationObserver', { value: MockMutationObserver, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'Element', { value: MockElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'Node', { value: MockElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'getComputedStyle', {
    value: () => ({ pointerEvents: 'auto', translate: 'none', color: 'rgb(255, 255, 255)' }),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (cb: FrameRequestCallback) => {
      rafSchedules += 1;
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    value: (id: number) => {
      rafQueue.delete(id);
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(performance, 'now', {
    value: () => nowMs,
    configurable: true,
    writable: true,
  });

  const flushFrame = (stepMs = 16.7) => {
    nowMs += stepMs;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(nowMs);
    }
    return entries.length;
  };

  const makeView = (opts: { cursorLight?: boolean; hoverBackdrop?: boolean; screenX?: number; screenY?: number }) => {
    const canvas = new MockCanvas(gl);
    const host = new MockElement();
    canvas.parentElement = host;
    const ctx = canvas.getContext('2d') as unknown as CanvasRenderingContext2D;
    let lensCalls = 0;
    let paintCalls = 0;
    const view: GlassView = {
      canvas: canvas as unknown as HTMLCanvasElement,
      ctx,
      dirty: true,
      visible: true,
      cursorLight: opts.cursorLight,
      hoverBackdrop: opts.hoverBackdrop,
      step: () => false,
      lens: (): GlassLens => {
        lensCalls += 1;
        return {
          left: 0,
          top: 0,
          width: 240,
          height: 160,
          unit: 1,
          cx: 120,
          cy: 80,
          hx: 100,
          hy: 60,
          radius: 28,
          bodyX: 0,
          bevel: 12,
          shadow: 0,
          shadowSoftness: 1,
          shadowOffset: 0,
          strength: 1,
          color: [1, 1, 1],
          surface: [1, 1, 1],
          edgeClear: 0.2,
          cursorLight: opts.cursorLight ?? true,
          pointerLight: true,
          refraction: {
            paint: (_back) => {
              paintCalls += 1;
            },
            refract: 24,
            magnify: 0,
            dispersion: 0,
            blurCenter: 0.35,
            blurEdge: 2.2,
            frost: 0.85,
            blur: 3,
          },
          screenX: opts.screenX ?? 220,
          screenY: opts.screenY ?? 180,
        };
      },
      lost: () => {},
    };
    return {
      view,
      get lensCalls() {
        return lensCalls;
      },
      get paintCalls() {
        return paintCalls;
      },
      resetCounts() {
        lensCalls = 0;
        paintCalls = 0;
      },
    };
  };

  const restore = () => {
    Object.defineProperty(globalThis, 'window', { value: saved.window, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: saved.document, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'MutationObserver', { value: saved.MutationObserver, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'requestAnimationFrame', { value: saved.requestAnimationFrame, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: saved.cancelAnimationFrame, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'Element', { value: saved.Element, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'Node', { value: saved.Node, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'getComputedStyle', { value: saved.getComputedStyle, configurable: true, writable: true });
    Object.defineProperty(performance, 'now', { value: saved.performanceNow, configurable: true, writable: true });
  };

  return {
    windowTarget,
    docElTarget,
    uniformCalls,
    get rafSchedules() {
      return rafSchedules;
    },
    get pendingRafs() {
      return rafQueue.size;
    },
    resetRafSchedules() {
      rafSchedules = 0;
    },
    flushFrame,
    makeView,
    restore,
  };
}

test('liquid-glass engine gates pointer wakes, lightOnly redraws, and 120ms refraction expiry by cursorLight', async () => {
  const harness = setupBrowserHarness();
  try {
    const { getGlassEngine } = await import('../src/components/liquid-glass/engine');
    const engine = getGlassEngine();
    assert.ok(engine, 'Expected WebGL2 glass engine to initialize under mock harness');

    // 1. Static card view with cursorLight: false (like GlassCard)
    const staticCard = harness.makeView({ cursorLight: false, screenX: 220, screenY: 180 });
    engine.add(staticCard.view);
    assert.equal(harness.flushFrame(), 1, 'Initial add() schedules first draw frame');
    assert.equal(staticCard.lensCalls, 1, 'Initial draw measures lens once');
    assert.equal(staticCard.paintCalls, 1, 'Initial draw paints refraction once');
    assert.equal(harness.pendingRafs, 0, 'Static card settles immediately after initial draw');

    // Sweep pointer 120 times right across the static card over > 2 seconds
    staticCard.resetCounts();
    harness.resetRafSchedules();
    for (let i = 0; i < 120; i++) {
      harness.windowTarget.dispatch('pointermove', {
        pointerType: 'mouse',
        clientX: 160 + i,
        clientY: 180,
      });
    }
    harness.docElTarget.dispatch('pointerleave', {});

    assert.equal(harness.rafSchedules, 0, 'Idle mouse sweep and pointerleave must not wake rAF when all visible views have cursorLight: false');
    assert.equal(harness.pendingRafs, 0);
    assert.equal(staticCard.lensCalls, 0, 'Static card lens() must not run during idle mouse sweep');
    assert.equal(staticCard.paintCalls, 0, 'Static card refraction.paint() must not run during idle mouse sweep');

    // 2. Explicit invalidation (glass-measure -> dirty = true, scroll -> repaint = true, resize) still repaints static card
    staticCard.view.dirty = true;
    engine.wake();
    assert.equal(harness.flushFrame(), 1);
    assert.equal(staticCard.lensCalls, 1, 'Explicit dirty invalidation redraws static card');
    assert.equal(staticCard.paintCalls, 1, 'Explicit dirty invalidation repaints refraction');

    staticCard.view.repaint = true;
    engine.wake();
    assert.equal(harness.flushFrame(), 1);
    assert.equal(staticCard.paintCalls, 2, 'Explicit repaint (scroll) repaints refraction');

    harness.windowTarget.dispatch('resize', {});
    assert.equal(harness.flushFrame(), 1);
    assert.equal(staticCard.paintCalls, 3, 'Viewport resize invalidates and repaints static card');

    // 3. Mixed views: add a cursorLight: true interactive view alongside the static card
    const litControl = harness.makeView({ cursorLight: true, screenX: 600, screenY: 300 });
    engine.add(litControl.view);
    assert.equal(harness.flushFrame(), 1);
    assert.equal(litControl.paintCalls, 1, 'Initial draw of lit view paints refraction once');

    staticCard.resetCounts();
    litControl.resetCounts();
    harness.resetRafSchedules();

    // Move mouse near the lit view over > 400ms (exceeding REPAINT_EVERY = 120ms)
    for (let step = 0; step < 10; step++) {
      harness.windowTarget.dispatch('pointermove', {
        pointerType: 'mouse',
        clientX: 600 + step * 3,
        clientY: 300,
      });
      harness.flushFrame(50);
    }

    assert.ok(harness.rafSchedules > 0, 'Mouse movement wakes engine when a visible cursorLight: true view exists');
    assert.ok(litControl.lensCalls >= 10, 'Lit view receives lightOnly redraws during mouse movement');
    assert.equal(litControl.paintCalls, 0, 'lightOnly frames must NOT expire cached refraction every 120ms for static cursorLight views');
    assert.equal(staticCard.lensCalls, 0, 'Static cursorLight: false card must NOT be redrawn when another view relights');
    assert.equal(staticCard.paintCalls, 0, 'Static cursorLight: false card must NOT repaint refraction when another view relights');
    assert.ok((harness.uniformCalls.get('uLightMix')?.[0] ?? 0) > 0, 'Lit view renders non-zero cursor light mix');

    // 4. pointerleave fades pointer.mix back to 0 for the lit view and settles
    harness.docElTarget.dispatch('pointerleave', {});
    assert.ok(harness.pendingRafs > 0, 'pointerleave wakes engine to fade active cursor light');
    let fadeFrames = 0;
    while (harness.pendingRafs > 0 && fadeFrames < 200) {
      harness.flushFrame(16.7);
      fadeFrames += 1;
    }
    assert.equal(harness.pendingRafs, 0, 'Cursor light fade settles and stops scheduling rAF');
    assert.equal(harness.uniformCalls.get('uLightMix')?.[0], 0, 'Cursor light mix fades cleanly to 0 on pointerleave');
    assert.equal(staticCard.lensCalls, 0, 'Static card remains untouched during lit view fade-out');

    // 5. Removing lit view restores zero-wake idle pointer sweep
    engine.remove(litControl.view);
    // Drain any meltsChanged wake from remove if any
    while (harness.pendingRafs > 0) harness.flushFrame(16.7);

    harness.resetRafSchedules();
    staticCard.resetCounts();
    harness.windowTarget.dispatch('pointermove', { pointerType: 'mouse', clientX: 220, clientY: 180 });
    harness.docElTarget.dispatch('pointerleave', {});
    assert.equal(harness.rafSchedules, 0, 'After removing lit view, pointermove/pointerleave no longer wake engine');

    // 6. Opt-in hoverBackdrop: true still allows 120ms refraction refreshes during near-pointer lightOnly frames
    const hoverTracked = harness.makeView({ cursorLight: true, hoverBackdrop: true, screenX: 400, screenY: 200 });
    engine.add(hoverTracked.view);
    assert.equal(harness.flushFrame(), 1);
    assert.equal(hoverTracked.paintCalls, 1);

    hoverTracked.resetCounts();
    harness.windowTarget.dispatch('pointermove', { pointerType: 'mouse', clientX: 400, clientY: 200 });
    harness.flushFrame(150);
    assert.equal(hoverTracked.paintCalls, 1, 'View opting into hoverBackdrop: true refreshes refraction after REPAINT_EVERY (120ms)');

    engine.remove(hoverTracked.view);
    engine.remove(staticCard.view);
  } finally {
    harness.restore();
  }
});
