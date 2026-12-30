import assert from 'node:assert/strict';
import test from 'node:test';
import { InputArbiter } from '../src/index.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import {
  buildCdpDragCommands,
  buildCdpDraggableProbeExpression,
} from '../src/runtime/cdp-drag.js';
import type { CdpBatchCommand } from '../src/vm-driver.js';

function makeBaseVm(overrides: Partial<McpVmController> = {}): McpVmController {
  const baseStatus = {
    runtime: 'apple-container' as const,
    vmName: 'hi0-space',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir: '/workspace',
    apps: [],
  };
  return {
    status: async () => baseStatus,
    ensureRunning: async () => baseStatus,
    launchApp: async (app) => ({ ok: true, app, pid: 100 }),
    reset: async () => baseStatus,
    ...overrides,
  };
}

interface FakeEl {
  tagName: string;
  draggable?: boolean;
  attrs?: Record<string, string>;
  parentElement?: FakeEl | null;
  shadowRoot?: FakeShadowRoot | null;
  rootNode?: FakeShadowRoot | null;
  hasAttribute: (name: string) => boolean;
  getRootNode: () => FakeShadowRoot | FakeEl;
}

interface FakeShadowRoot {
  host: FakeEl;
  elementFromPoint: (x: number, y: number) => FakeEl | null;
}

function makeFakeEl(opts: {
  tagName: string;
  draggable?: boolean;
  attrs?: Record<string, string>;
  parentElement?: FakeEl | null;
  shadowRoot?: FakeShadowRoot | null;
  rootNode?: FakeShadowRoot | null;
}): FakeEl {
  const attrs = opts.attrs ?? {};
  const el: FakeEl = {
    tagName: opts.tagName,
    draggable: opts.draggable ?? false,
    attrs,
    parentElement: opts.parentElement ?? null,
    shadowRoot: opts.shadowRoot ?? null,
    rootNode: opts.rootNode ?? null,
    hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
    getRootNode: () => el.rootNode ?? el,
  };
  return el;
}

function evalDraggableProbe(hitEl: FakeEl | null, x = 50, y = 50): unknown {
  const expr = buildCdpDraggableProbeExpression(x, y);
  const fakeDocument = {
    elementFromPoint: (px: number, py: number) => {
      assert.equal(px, x);
      assert.equal(py, y);
      return hitEl;
    },
  };
  return new Function('document', `return (${expr});`)(fakeDocument);
}

test('buildCdpDragCommands produces 7..15 exact mouse events with preserved fields', () => {
  // Short drag (40px -> ceil(40/24)=2 -> clamped to 4 steps -> 7 commands)
  const shortCmds = buildCdpDragCommands({ x: 10, y: 20, endX: 50, endY: 20, button: 'left' });
  assert.equal(shortCmds.length, 7);
  assert.deepEqual(shortCmds[0], {
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseMoved', x: 10, y: 20, button: 'none', buttons: 0, pointerType: 'mouse' },
  });
  assert.deepEqual(shortCmds[1], {
    method: 'Input.dispatchMouseEvent',
    params: {
      type: 'mousePressed',
      x: 10,
      y: 20,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      pointerType: 'mouse',
    },
  });
  assert.deepEqual(
    shortCmds.slice(2, 6).map((c) => c.params),
    [
      { type: 'mouseMoved', x: 20, y: 20, button: 'left', buttons: 1, pointerType: 'mouse' },
      { type: 'mouseMoved', x: 30, y: 20, button: 'left', buttons: 1, pointerType: 'mouse' },
      { type: 'mouseMoved', x: 40, y: 20, button: 'left', buttons: 1, pointerType: 'mouse' },
      { type: 'mouseMoved', x: 50, y: 20, button: 'left', buttons: 1, pointerType: 'mouse' },
    ],
  );
  assert.deepEqual(shortCmds[6], {
    method: 'Input.dispatchMouseEvent',
    params: {
      type: 'mouseReleased',
      x: 50,
      y: 20,
      button: 'left',
      buttons: 0,
      clickCount: 1,
      pointerType: 'mouse',
    },
  });

  // Long drag (400px -> clamped to 12 steps -> 15 commands) with right/middle button masks
  const rightCmds = buildCdpDragCommands({ x: 0, y: 0, endX: 400.4, endY: 0, button: 'right' });
  assert.equal(rightCmds.length, 15);
  assert.equal(rightCmds[1].params?.buttons, 2);
  assert.equal(rightCmds[14].params?.x, 400);
  assert.equal(rightCmds[14].params?.buttons, 0);

  const midCmds = buildCdpDragCommands({ x: 10, y: 10, endX: 20, endY: 20, button: 'middle' });
  assert.equal(midCmds.length, 7);
  assert.equal(midCmds[1].params?.buttons, 4);
});

test('buildCdpDraggableProbeExpression detects draggable, ancestor draggable, a[href], img, iframe, and shadow DOM', () => {
  // Null hit -> false
  assert.equal(evalDraggableProbe(null), false);

  // Plain canvas / div / range slider -> false
  const plainDiv = makeFakeEl({ tagName: 'DIV' });
  assert.equal(evalDraggableProbe(plainDiv), false);
  const rangeInput = makeFakeEl({ tagName: 'INPUT', attrs: { type: 'range' } });
  assert.equal(evalDraggableProbe(rangeInput), false);

  // Direct draggable="true" -> true
  const draggableCard = makeFakeEl({ tagName: 'DIV', draggable: true });
  assert.equal(evalDraggableProbe(draggableCard), true);

  // Ancestor draggable="true" -> true
  const innerSpan = makeFakeEl({ tagName: 'SPAN', parentElement: draggableCard });
  assert.equal(evalDraggableProbe(innerSpan), true);

  // <a href="..."> -> true, <a> without href -> false
  const linkWithHref = makeFakeEl({ tagName: 'A', attrs: { href: 'https://example.com' } });
  const linkChild = makeFakeEl({ tagName: 'SPAN', parentElement: linkWithHref });
  assert.equal(evalDraggableProbe(linkChild), true);
  const linkNoHref = makeFakeEl({ tagName: 'A' });
  assert.equal(evalDraggableProbe(linkNoHref), false);

  // <img> and <iframe> -> true
  assert.equal(evalDraggableProbe(makeFakeEl({ tagName: 'IMG' })), true);
  assert.equal(evalDraggableProbe(makeFakeEl({ tagName: 'IFRAME' })), true);

  // Open shadow root: inner draggable element -> true
  const shadowHostPlain = makeFakeEl({ tagName: 'MY-CARD' });
  const innerDraggable = makeFakeEl({ tagName: 'DIV', draggable: true });
  const shadowRoot1: FakeShadowRoot = {
    host: shadowHostPlain,
    elementFromPoint: () => innerDraggable,
  };
  innerDraggable.rootNode = shadowRoot1;
  shadowHostPlain.shadowRoot = shadowRoot1;
  assert.equal(evalDraggableProbe(shadowHostPlain), true);

  // Open shadow root: non-draggable inner element inside draggable host -> true
  const shadowHostDraggable = makeFakeEl({ tagName: 'MY-ITEM', draggable: true });
  const innerPlain = makeFakeEl({ tagName: 'SPAN' });
  const shadowRoot2: FakeShadowRoot = {
    host: shadowHostDraggable,
    elementFromPoint: () => innerPlain,
  };
  innerPlain.rootNode = shadowRoot2;
  shadowHostDraggable.shadowRoot = shadowRoot2;
  assert.equal(evalDraggableProbe(shadowHostDraggable), true);

  // Open shadow root: neither host nor inner is draggable -> false
  const shadowHostClean = makeFakeEl({ tagName: 'MY-SLIDER' });
  const innerThumb = makeFakeEl({ tagName: 'DIV' });
  const shadowRoot3: FakeShadowRoot = {
    host: shadowHostClean,
    elementFromPoint: () => innerThumb,
  };
  innerThumb.rootNode = shadowRoot3;
  shadowHostClean.shadowRoot = shadowRoot3;
  assert.equal(evalDraggableProbe(shadowHostClean), false);
});

test('ui_pointer drag batches non-draggable targets in one cdpBatch call and preserves payload', async () => {
  const arbiter = new InputArbiter();
  const batchCalls: Array<{ commands: readonly CdpBatchCommand[]; targetId?: string }> = [];
  const singleMouseCalls: Array<Record<string, unknown>> = [];
  let probeCalls = 0;

  const vm = makeBaseVm({
    cdpTargets: async () => [
      { targetId: 'tab-drag', type: 'page', title: 'Canvas', url: 'https://example.com', attached: true },
    ],
    cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
      if (method === 'Page.getFrameTree') {
        return { ok: true, targetId: targetId ?? 'tab-drag', result: { frameTree: { frame: { id: 'f1' } } } as T };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { ok: true, targetId: targetId ?? 'tab-drag', result: { executionContextId: 7 } as T };
      }
      if (method === 'Runtime.evaluate') {
        probeCalls += 1;
        return { ok: true, targetId: targetId ?? 'tab-drag', result: { result: { value: false } } as T };
      }
      if (method === 'Input.dispatchMouseEvent') {
        singleMouseCalls.push(params ?? {});
      }
      return { ok: true, targetId: targetId ?? 'tab-drag', result: {} as T };
    },
    cdpBatch: async (commands, targetId) => {
      batchCalls.push({ commands, targetId });
      return { ok: true, targetId: targetId ?? 'tab-drag', results: commands.map(() => ({})) };
    },
  });

  const runtime = createMcpRuntime({ arbiter, vm });
  const started = performance.now();
  const res = await runtime.executeTool('ui_pointer', {
    action: 'drag',
    channel: 'cdp',
    targetId: 'tab-drag',
    x: 100,
    y: 120,
    endX: 340,
    endY: 120,
  });
  const elapsedMs = performance.now() - started;

  assert.equal(res.ok, true);
  assert.deepEqual(res.data, {
    action: 'drag',
    button: 'left',
    channel: 'cdp',
    x: 100,
    y: 120,
  });
  assert.equal(probeCalls, 1);
  assert.equal(batchCalls.length, 1);
  assert.equal(singleMouseCalls.length, 0);
  const expected = buildCdpDragCommands({ x: 100, y: 120, endX: 340, endY: 120, button: 'left' });
  assert.deepEqual(batchCalls[0].commands, expected);
  assert.ok(elapsedMs < 50, `Expected batched drag to avoid sleeps, took ${elapsedMs.toFixed(1)}ms`);
});

test('ui_pointer drag uses zero-sleep sequential dispatch on draggable targets, non-boolean probes, and probe errors', async () => {
  for (const mode of ['draggable', 'non-boolean', 'probe-error'] as const) {
    const arbiter = new InputArbiter();
    let batchCount = 0;
    const sequentialCmds: CdpBatchCommand[] = [];

    const vm = makeBaseVm({
      cdpTargets: async () => [
        { targetId: 'tab-dnd', type: 'page', title: 'DnD', url: 'https://example.com', attached: true },
      ],
      cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
        if (method === 'Page.getFrameTree') {
          return { ok: true, targetId: targetId ?? 'tab-dnd', result: { frameTree: { frame: { id: 'f1' } } } as T };
        }
        if (method === 'Page.createIsolatedWorld') {
          return { ok: true, targetId: targetId ?? 'tab-dnd', result: { executionContextId: 9 } as T };
        }
        if (method === 'Runtime.evaluate') {
          if (mode === 'probe-error') {
            return { ok: false, targetId: targetId ?? 'tab-dnd', error: 'Execution context destroyed' };
          }
          if (mode === 'non-boolean') {
            return { ok: true, targetId: targetId ?? 'tab-dnd', result: { result: { value: undefined } } as T };
          }
          return { ok: true, targetId: targetId ?? 'tab-dnd', result: { result: { value: true } } as T };
        }
        if (method === 'Input.dispatchMouseEvent') {
          sequentialCmds.push({ method, params });
        }
        return { ok: true, targetId: targetId ?? 'tab-dnd', result: {} as T };
      },
      cdpBatch: async (commands, targetId) => {
        batchCount += 1;
        return { ok: true, targetId: targetId ?? 'tab-dnd', results: commands.map(() => ({})) };
      },
    });

    const runtime = createMcpRuntime({ arbiter, vm });
    const started = performance.now();
    const res = await runtime.executeTool('ui_pointer', {
      action: 'drag',
      channel: 'cdp',
      targetId: 'tab-dnd',
      x: 50,
      y: 60,
      endX: 250,
      endY: 160,
    });
    const elapsedMs = performance.now() - started;

    assert.equal(res.ok, true, `mode=${mode} should succeed`);
    assert.equal(batchCount, 0, `mode=${mode} must not call cdpBatch`);
    const expected = buildCdpDragCommands({ x: 50, y: 60, endX: 250, endY: 160, button: 'left' });
    assert.deepEqual(sequentialCmds, expected, `mode=${mode} must preserve exact command order`);
    assert.ok(elapsedMs < 60, `mode=${mode} must not include hardcoded sleeps (took ${elapsedMs.toFixed(1)}ms)`);
  }
});

test('ui_pointer drag honors explicit stepDelayMs > 0 and falls back cleanly when cdpBatch is absent', async () => {
  // 1. Explicit stepDelayMs > 0 skips probe and sleeps between interpolated steps
  {
    const arbiter = new InputArbiter();
    let probeCalls = 0;
    let batchCount = 0;
    const sequentialCmds: CdpBatchCommand[] = [];

    const vm = makeBaseVm({
      cdpTargets: async () => [
        { targetId: 'tab-delay', type: 'page', title: 'Delay', url: 'https://example.com', attached: true },
      ],
      cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
        if (method === 'Runtime.evaluate') probeCalls += 1;
        if (method === 'Input.dispatchMouseEvent') sequentialCmds.push({ method, params });
        return { ok: true, targetId: targetId ?? 'tab-delay', result: {} as T };
      },
      cdpBatch: async (commands, targetId) => {
        batchCount += 1;
        return { ok: true, targetId: targetId ?? 'tab-delay', results: commands.map(() => ({})) };
      },
    });

    const runtime = createMcpRuntime({ arbiter, vm });
    const started = performance.now();
    const res = await runtime.executeTool('ui_pointer', {
      action: 'drag',
      channel: 'cdp',
      targetId: 'tab-delay',
      x: 10,
      y: 10,
      endX: 50,
      endY: 10,
      stepDelayMs: 6,
    });
    const elapsedMs = performance.now() - started;

    assert.equal(res.ok, true);
    assert.equal(probeCalls, 0);
    assert.equal(batchCount, 0);
    assert.equal(sequentialCmds.length, 7);
    assert.ok(elapsedMs >= 18, `Expected stepDelayMs=6 across 4 steps (~24ms), got ${elapsedMs.toFixed(1)}ms`);
  }

  // 2. When cdpBatch is absent and probe returns false, cdpBatchOrSequential falls back sequentially
  {
    const arbiter = new InputArbiter();
    const sequentialCmds: CdpBatchCommand[] = [];

    const vm = makeBaseVm({
      cdpTargets: async () => [
        { targetId: 'tab-nobatch', type: 'page', title: 'NoBatch', url: 'https://example.com', attached: true },
      ],
      cdpCommand: async <T>(method: string, params?: Record<string, unknown>, targetId?: string) => {
        if (method === 'Page.getFrameTree') {
          return { ok: true, targetId: targetId ?? 'tab-nobatch', result: { frameTree: { frame: { id: 'f1' } } } as T };
        }
        if (method === 'Page.createIsolatedWorld') {
          return { ok: true, targetId: targetId ?? 'tab-nobatch', result: { executionContextId: 11 } as T };
        }
        if (method === 'Runtime.evaluate') {
          return { ok: true, targetId: targetId ?? 'tab-nobatch', result: { result: { value: false } } as T };
        }
        if (method === 'Input.dispatchMouseEvent') {
          sequentialCmds.push({ method, params });
        }
        return { ok: true, targetId: targetId ?? 'tab-nobatch', result: {} as T };
      },
    });

    const runtime = createMcpRuntime({ arbiter, vm });
    const res = await runtime.executeTool('ui_pointer', {
      action: 'drag',
      channel: 'cdp',
      targetId: 'tab-nobatch',
      x: 10,
      y: 20,
      endX: 90,
      endY: 20,
    });
    assert.equal(res.ok, true);
    const expected = buildCdpDragCommands({ x: 10, y: 20, endX: 90, endY: 20, button: 'left' });
    assert.deepEqual(sequentialCmds, expected);
  }
});
