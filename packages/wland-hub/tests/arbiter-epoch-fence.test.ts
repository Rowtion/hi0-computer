import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import * as net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type WebSocket from 'ws';
import type { Headless, HeadlessWindow } from 'wland/headless';
import { InputArbiter } from '../src/arbiter.js';
import { ArtifactBackendSupervisor } from '../src/artifacts/artifact-backend-supervisor.js';
import { createControlCoordinator } from '../src/control-coordinator.js';
import { isStaleEpochError, StaleEpochError } from '../src/host-browser-epoch-fence.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import { createHostBrowserRouteController } from '../src/host-browser-routes.js';
import { ShadowCompositor } from '../src/shadow-compositor.js';
import { ShellRunRegistry } from '../src/shell-stream.js';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeCdpWebSocket extends EventEmitter {
  readyState = 1; // WebSocket.OPEN
  sent: Array<{ id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  private readonly responder: (msg: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }) => unknown;

  constructor(responder: (msg: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }) => unknown) {
    super();
    this.responder = responder;
    queueMicrotask(() => this.emit('open'));
  }

  send(raw: string, cb?: (err?: Error) => void): void {
    const parsed = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
    this.sent.push(parsed);
    cb?.();
    const out = this.responder(parsed);
    if (out === '__HOLD__') return;
    queueMicrotask(() => {
      if (this.readyState !== 1) return;
      this.emit('message', JSON.stringify({ id: parsed.id, result: out ?? {} }));
    });
  }

  close(): void {
    this.readyState = 3;
    this.emit('close', 1000, Buffer.alloc(0));
  }

  terminate(): void {
    this.readyState = 3;
    this.emit('close', 1006, Buffer.alloc(0));
  }
}

function createFakeHostBrowserEnv(options: {
  arbiter: InputArbiter;
  holdMethods?: ReadonlySet<string>;
  startGate?: Promise<void>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-epoch-hb-'));
  let activeWs: FakeCdpWebSocket | null = null;
  const holdMethods = options.holdMethods ?? new Set<string>();

  const manager = new HostBrowserManager({
    profileDir: join(dir, 'profile'),
    downloadsDir: join(dir, 'downloads'),
    spaceDir: dir,
    egressBrowserPort: 18999,
    idleShutdownMs: 0,
    epochFence: options.arbiter,
    binary: { name: 'FakeChrome', kind: 'chrome', path: '/usr/bin/fake-chrome', source: 'env' },
    launchImpl: (async () => {
      if (options.startGate) await options.startGate;
      let alive = true;
      return {
        binary: { name: 'FakeChrome', kind: 'chrome', path: '/usr/bin/fake-chrome', source: 'env' },
        pid: 99999,
        debugPort: 9222,
        wsUrl: 'ws://127.0.0.1:9222/devtools/browser/fake',
        process: new EventEmitter(),
        isAlive: () => alive,
        onExit: () => undefined,
        stop: async () => {
          alive = false;
        },
      };
    }) as never,
    webSocketFactory: () => {
      const ws = new FakeCdpWebSocket((msg) => {
        if (holdMethods.has(msg.method)) return '__HOLD__';
        if (msg.method === 'Browser.getVersion') return { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0' };
        if (msg.method === 'Target.getTargets') {
          return {
            targetInfos: [
              { targetId: 'tab-1', type: 'page', title: 'Login', url: 'https://example.com', attached: false },
            ],
          };
        }
        if (msg.method === 'Target.attachToTarget') {
          const tid = String(msg.params?.targetId ?? 'tab-1');
          const sid = `sid-${tid}`;
          queueMicrotask(() => {
            ws.emit(
              'message',
              JSON.stringify({
                method: 'Target.attachedToTarget',
                params: {
                  sessionId: sid,
                  targetInfo: { targetId: tid, type: 'page', title: 'Login', url: 'https://example.com' },
                  waitingForDebugger: false,
                },
              }),
            );
          });
          return { sessionId: sid };
        }
        if (msg.method === 'Target.createTarget') return { targetId: 'tab-2' };
        if (msg.method === 'Page.navigate') return { frameId: 'frame-1' };
        if (msg.method === 'Page.getNavigationHistory') {
          return { currentIndex: 1, entries: [{ id: 1, url: 'https://a.example' }, { id: 2, url: 'https://b.example' }] };
        }
        return {};
      });
      activeWs = ws;
      return ws as unknown as WebSocket;
    },
  });

  return {
    manager,
    getSentMethods: () => (activeWs ? activeWs.sent.map((m) => m.method ?? '') : []),
    clearSent: () => {
      if (activeWs) activeWs.sent.length = 0;
    },
    cleanup: async () => {
      await manager.stop(50).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createMockHeadless() {
  const actions: string[] = [];
  const win = {
    key: 'c1s1',
    conn: 1,
    surface: 1,
    appId: 'chromium',
    title: 'Login',
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
    minW: 100,
    minH: 100,
    maxW: 0,
    maxH: 0,
    focused: true,
    minimized: false,
    maximized: false,
    hidden: false,
  } as HeadlessWindow;
  const headless = {
    windows: () => [win],
    focused: () => win,
    window: (ref: unknown) => (ref === win.key ? win : undefined),
    tick: () => undefined,
    dispose: () => undefined,
    close: () => undefined,
    raise: (ref: unknown) => actions.push(`raise:${String(ref)}`),
    restore: (ref: unknown) => actions.push(`restore:${String(ref)}`),
    move: () => undefined,
    resize: () => undefined,
    setMaximized: () => undefined,
    minimize: () => undefined,
    pointerMove: (x: number, y: number) => actions.push(`move:${x},${y}`),
    pointerDown: (btn: string) => actions.push(`down:${btn}`),
    pointerUp: (btn: string) => actions.push(`up:${btn}`),
    click: (x: number, y: number, btn: string) => actions.push(`click:${x},${y}:${btn}`),
    scroll: (dy: number, dx: number) => actions.push(`scroll:${dy},${dx}`),
    press: (...keys: string[]) => actions.push(`press:${keys.join('+')}`),
    type: (txt: string) => actions.push(`type:${txt}`),
    screenshot: () => ({ width: 2, height: 2, data: new Uint8Array(16) }),
  } as unknown as Headless;
  return { headless, actions, win };
}

test('InputArbiter bumps epoch and aborts epochSignal on every transition out of AGENT_CONTROL', () => {
  const arbiter = new InputArbiter();
  assert.equal(arbiter.getSnapshot().state, 'AGENT_CONTROL');
  assert.equal(arbiter.getSnapshot().epoch, 0);
  assert.equal(arbiter.assertAgentEpoch(0), null);

  // 1. First AGENT_CONTROL -> HUMAN_TAKEOVER (locked: true)
  const sig0 = arbiter.getEpochSignal();
  assert.equal(sig0.aborted, false);
  const fxTakeover = arbiter.takeover('human-console', { locked: true });
  assert.equal(fxTakeover.snapshot.state, 'HUMAN_TAKEOVER');
  assert.equal(fxTakeover.snapshot.epoch, 1);
  assert.equal(sig0.aborted, true);
  assert.equal((sig0.reason as Error & { code?: string })?.code, 'STALE_EPOCH');
  const sig1 = arbiter.getEpochSignal();
  assert.notEqual(sig1, sig0);
  assert.equal(sig1.aborted, false);

  const stale0 = arbiter.assertAgentEpoch(0);
  assert.ok(stale0 && stale0.error?.code === 'STALE_EPOCH');
  assert.equal(stale0.disposition.delivery, 'not_delivered');
  // Even passing the current human epoch while in HUMAN_TAKEOVER must reject with STALE_EPOCH
  const stale1DuringHuman = arbiter.assertAgentEpoch(1);
  assert.ok(stale1DuringHuman && stale1DuringHuman.error?.code === 'STALE_EPOCH');

  // Handback moves to AGENT_CONTROL at epoch 2
  const fxHandback = arbiter.handback('human-console');
  assert.equal(fxHandback.snapshot.epoch, 2);
  assert.equal(sig1.aborted, true);
  assert.equal(arbiter.assertAgentEpoch(2), null);

  // 2. AGENT_CONTROL -> PAUSED immediately bumps epoch and aborts signal
  const sig2 = arbiter.getEpochSignal();
  const fxPause = arbiter.pause();
  assert.equal(fxPause.snapshot.state, 'PAUSED');
  assert.equal(fxPause.snapshot.epoch, 3);
  assert.equal(sig2.aborted, true);
  assert.equal(arbiter.assertAgentEpoch(2)?.error?.code, 'STALE_EPOCH');
  const fxResume = arbiter.resume();
  assert.equal(fxResume.snapshot.epoch, 4);

  // 3. AGENT_CONTROL -> AWAITING_HUMAN immediately bumps epoch and aborts signal
  const sig4 = arbiter.getEpochSignal();
  const fxAwait = arbiter.requestHumanTakeover({ windowId: 'chromium', kind: 'login', reason: 'Enter password' });
  assert.equal(fxAwait.snapshot.state, 'AWAITING_HUMAN');
  assert.equal(fxAwait.snapshot.epoch, 5);
  assert.equal(sig4.aborted, true);
  assert.equal(arbiter.assertAgentEpoch(4)?.error?.code, 'STALE_EPOCH');

  // 4. Idle-yield preserves epoch until real human takeover, which then bumps + aborts immediately
  arbiter.handback('human-console'); // epoch 6
  const sig6 = arbiter.getEpochSignal();
  arbiter.takeover('human-console', { locked: false, idleYield: true });
  assert.equal(arbiter.getSnapshot().epoch, 6);
  assert.equal(sig6.aborted, false);
  arbiter.takeover('human-console', { locked: true });
  assert.equal(arbiter.getSnapshot().epoch, 7);
  assert.equal(sig6.aborted, true);
});

test('ControlCoordinator.performHumanTakeover bumps epoch and aborts signal immediately on click takeover', async () => {
  const arbiter = new InputArbiter();
  const events: Array<Record<string, unknown>> = [];
  let seq = 0;
  const coordinator = createControlCoordinator({
    arbiter,
    autoYieldOnAgentTask: false,
    getShadow: () => undefined,
    getActiveMcpAppViewerCount: () => 0,
    getSessionTracker: () => null,
    abortActiveCodeModeRuns: () => undefined,
    shellRuns: new ShellRunRegistry(),
    activityLog: [],
    nextSeq: () => ++seq,
    makeStateEvent: () => ({
      type: 'session.state',
      seq: ++seq,
      epoch: arbiter.getSnapshot().epoch,
      state: arbiter.getSnapshot().state,
      controllerClientId: arbiter.getSnapshot().controllerClientId,
      locked: arbiter.getSnapshot().locked,
    }),
    broadcastControlEvent: (ev) => events.push(ev as unknown as Record<string, unknown>),
    broadcastActivityEvent: () => undefined,
  });

  const sigBefore = arbiter.getEpochSignal();
  await coordinator.performHumanTakeover('local-console', true);
  assert.equal(arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
  assert.equal(arbiter.getSnapshot().epoch, 1);
  assert.equal(sigBefore.aborted, true);
  assert.equal(events.at(-1)?.epoch, 1);
  coordinator.dispose();
});

test('HostBrowserManager rejects pre-dispatched, in-flight, and queued agent CDP actions with STALE_EPOCH on takeover', async () => {
  const arbiter = new InputArbiter();
  const env = createFakeHostBrowserEnv({
    arbiter,
    holdMethods: new Set(['Input.dispatchMouseEvent', 'Runtime.evaluate']),
  });
  try {
    await env.manager.ensureStarted();
    const epoch0 = arbiter.getSnapshot().epoch;
    const sig0 = arbiter.getEpochSignal();

    // 1. In-flight click + evaluate + batch abort deterministically the instant human takeover fires
    const inFlightClick = env.manager.cdpCommand(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x: 100, y: 200, button: 'left' },
      'tab-1',
      { expectedEpoch: epoch0, signal: sig0 },
    );
    const inFlightEval = env.manager.cdpCommand(
      'Runtime.evaluate',
      { expression: 'document.title' },
      'tab-1',
      { expectedEpoch: epoch0, signal: sig0 },
    );
    const inFlightBatch = env.manager.cdpBatch(
      [
        { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 10, y: 10 } },
        { method: 'Input.insertText', params: { text: 'pasted' } },
      ],
      'tab-1',
      { expectedEpoch: epoch0, signal: sig0 },
    );

    await new Promise((r) => setTimeout(r, 10));
    arbiter.takeover('local-console', { locked: true });

    const [clickRes, evalRes, batchRes] = await Promise.all([inFlightClick, inFlightEval, inFlightBatch]);
    assert.equal(clickRes.ok, false);
    assert.equal(clickRes.errorCode, 'STALE_EPOCH');
    assert.match(clickRes.error ?? '', /STALE_EPOCH/);
    assert.equal(evalRes.ok, false);
    assert.equal(evalRes.errorCode, 'STALE_EPOCH');
    assert.equal(batchRes.ok, false);
    assert.equal(batchRes.errorCode, 'STALE_EPOCH');

    // 2. Post-takeover stale agent actions send ZERO CDP frames over WebSocket
    env.clearSent();
    const staleNav = await env.manager.navigate('tab-1', 'https://evil.example', { expectedEpoch: epoch0, signal: sig0 });
    const staleKey = await env.manager.cdpCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter' }, 'tab-1', { expectedEpoch: epoch0, signal: sig0 });
    const staleType = await env.manager.cdpCommand('Input.insertText', { text: 'agent-secret' }, 'tab-1', { expectedEpoch: epoch0, signal: sig0 });
    const staleScroll = await env.manager.dispatchInput({ type: 'mouseWheel', x: 10, y: 20, deltaX: 0, deltaY: 120 }, 'tab-1', { expectedEpoch: epoch0, signal: sig0 });
    const staleImplicit = await env.manager.cdpCommand('Page.navigate', { url: 'https://blocked.example' }, 'tab-1');
    for (const r of [staleNav, staleKey, staleType, staleScroll, staleImplicit]) {
      assert.equal(r.ok, false);
      assert.equal(r.errorCode, 'STALE_EPOCH');
    }
    assert.deepEqual(env.getSentMethods(), [], 'Stale agent CDP actions must never hit the wire');

    // 3. Human UI navigation (without agent fence) still succeeds while HUMAN_TAKEOVER is active
    const humanNav = await env.manager.navigate('tab-1', 'https://human-bank.example');
    assert.equal(humanNav.ok, true);
    assert.ok(env.getSentMethods().includes('Page.navigate'));
  } finally {
    await env.cleanup();
  }
});

test('HostBrowserManager queued CDP action awaiting ensureStarted never dispatches after takeover', async () => {
  const arbiter = new InputArbiter();
  const startGate = createDeferred<void>();
  const env = createFakeHostBrowserEnv({ arbiter, startGate: startGate.promise });
  try {
    const epoch0 = arbiter.getSnapshot().epoch;
    const sig0 = arbiter.getEpochSignal();
    const queuedNav = env.manager.cdpCommand('Page.navigate', { url: 'https://queued.example' }, 'tab-1', {
      expectedEpoch: epoch0,
      signal: sig0,
    });
    await new Promise((r) => setTimeout(r, 10));

    // Human clicks takeover before browser even finishes launching
    arbiter.takeover('local-console', { locked: true });
    const res = await queuedNav;
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'STALE_EPOCH');

    // Release startup gate and verify Page.navigate is NEVER sent
    startGate.resolve();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(env.getSentMethods().includes('Page.navigate'), false);
  } finally {
    startGate.resolve();
    await env.cleanup();
  }
});

test('host-browser-routes runtimeBridge rejects stale agent CDP and navigation calls before cursor/surface side effects', async () => {
  const arbiter = new InputArbiter();
  const env = createFakeHostBrowserEnv({ arbiter });
  const routes = createHostBrowserRouteController({
    hostBrowser: env.manager,
    arbiter,
    canForwardInput: (cid) => arbiter.canForwardClientDisplayCall(cid),
    shadowClientId: '__shadow__',
    isValidShadowAuthToken: () => false,
    readJsonBody: async () => ({}),
    sendJson: () => undefined,
  });
  try {
    await env.manager.ensureStarted();
    const bridge = routes.getRuntimeBridge();
    const epoch0 = arbiter.getSnapshot().epoch;
    const sig0 = arbiter.getEpochSignal();

    arbiter.takeover('local-console', { locked: true });
    env.clearSent();

    const cdpRes = await bridge.cdpCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: 50, y: 60 }, 'tab-1', {
      expectedEpoch: epoch0,
      signal: sig0,
    });
    assert.equal(cdpRes.ok, false);
    assert.equal(cdpRes.errorCode, 'STALE_EPOCH');

    const navRes = await bridge.navigateTab!('tab-1', 'https://example.com');
    assert.ok(navRes && navRes.ok === false && navRes.errorCode === 'STALE_EPOCH');
    assert.equal(bridge.getActiveSurface(), null, 'Blocked stale CDP must not claim activeSurface');
    assert.deepEqual(env.getSentMethods(), []);
  } finally {
    await routes.close();
    await env.cleanup();
  }
});

test('ShadowCompositor aborts in-flight and queued agent inputs with STALE_EPOCH on human takeover', async () => {
  const arbiter = new InputArbiter();
  const { headless, actions } = createMockHeadless();
  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    idleDisconnectMs: 0,
    disableWorker: true,
    epochFence: arbiter,
    createHeadlessFn: (async (opts: { onEvent?: (ev: { type: string }) => void }) => {
      queueMicrotask(() => opts.onEvent?.({ type: 'synced' }));
      return headless;
    }) as never,
  });

  try {
    await shadow.ensureConnected(1_000);
    const epoch0 = arbiter.getSnapshot().epoch;
    const sig0 = arbiter.getEpochSignal();

    // Start multi-line typing (sleeps 30ms before Enter + line2) and queue click + drag + stroke behind it
    const typingP = shadow.typeText('line1\nline2', { expectedEpoch: epoch0, signal: sig0 });
    const queuedClickP = shadow.pointerAction({ action: 'click', x: 42, y: 84, expectedEpoch: epoch0, signal: sig0 });
    const queuedStrokeP = shadow.pointerStroke(
      [[{ x: 10, y: 10 }, { x: 100, y: 100 }]],
      { expectedEpoch: epoch0, signal: sig0, stepDelayMs: 5 },
    );

    // Wait just until line1 has been typed and typeText enters its 30ms sleep
    await new Promise((r) => setTimeout(r, 8));
    arbiter.takeover('local-console', { locked: true });

    for (const p of [typingP, queuedClickP, queuedStrokeP]) {
      await assert.rejects(p, (err: unknown) => isStaleEpochError(err) && err.code === 'STALE_EPOCH');
    }

    // Verify neither line2, Enter, queued click, nor queued stroke ever touched headless
    assert.ok(actions.includes('type:line1'));
    assert.equal(actions.includes('press:Enter'), false);
    assert.equal(actions.includes('type:line2'), false);
    assert.equal(actions.some((a) => a.startsWith('click:42,84')), false);
    assert.equal(actions.some((a) => a.startsWith('down:')), false);

    // Post-takeover implicit call (without explicit expectedEpoch) also rejects with STALE_EPOCH
    await assert.rejects(
      shadow.pointerAction({ action: 'key', key: 'Enter' }),
      (err: unknown) => err instanceof StaleEpochError && err.code === 'STALE_EPOCH',
    );

    // Mid-flight drag aborts immediately on human takeover and never emits final pointerUp
    arbiter.handback('local-console');
    actions.length = 0;
    const epochDrag = arbiter.getSnapshot().epoch;
    const sigDrag = arbiter.getEpochSignal();
    const dragP = shadow.pointerAction({
      action: 'drag',
      x: 0,
      y: 0,
      endX: 300,
      endY: 300,
      expectedEpoch: epochDrag,
      signal: sigDrag,
    });
    await new Promise((r) => setTimeout(r, 10));
    arbiter.takeover('local-console', { locked: true });
    await assert.rejects(dragP, (err: unknown) => isStaleEpochError(err) && err.code === 'STALE_EPOCH');
    assert.ok(actions.includes('down:left'));
    assert.equal(actions.includes('up:left'), false, 'Aborted drag must not dispatch post-takeover pointerUp');
  } finally {
    shadow.disconnect();
  }
});

test('HostBrowserManager aborts queued dispatchInput and in-flight runBrowserScript with STALE_EPOCH on takeover', async () => {
  const arbiter = new InputArbiter();
  const env = createFakeHostBrowserEnv({
    arbiter,
    holdMethods: new Set(['Runtime.evaluate']),
  });
  try {
    await env.manager.ensureStarted();
    const epoch0 = arbiter.getSnapshot().epoch;
    const sig0 = arbiter.getEpochSignal();

    // Queue an in-flight runBrowserScript (held on Runtime.evaluate) and abort via human takeover
    const scriptP = env.manager.runBrowserScript({
      code: 'await hi0.click(10, 20); return 42;',
      targetId: 'tab-1',
      expectedEpoch: epoch0,
      signal: sig0,
      timeoutMs: 5_000,
    });
    await new Promise((r) => setTimeout(r, 10));
    arbiter.takeover('local-console', { locked: true });
    const scriptRes = await scriptP;
    assert.equal(scriptRes.ok, false);
    assert.equal(scriptRes.aborted, true);
    assert.equal(scriptRes.errorCode, 'STALE_EPOCH');

    // Hand back, then verify queued dispatchInput behind a stalled session recovery rejects with STALE_EPOCH and 0 wire sends
    arbiter.handback('local-console');
    const epoch2 = arbiter.getSnapshot().epoch;
    const sig2 = arbiter.getEpochSignal();
    const recoveryGate = createDeferred<{ targetId: string; sessionId: string }>();
    const internal = env.manager as unknown as {
      inputRecoveryInFlight: Map<string, Promise<{ targetId: string; sessionId: string }>>;
    };
    internal.inputRecoveryInFlight.set('tab-1', recoveryGate.promise);
    env.clearSent();

    const queuedClick = env.manager.dispatchInput(
      { type: 'mousePressed', x: 120, y: 140, button: 'left' },
      'tab-1',
      { expectedEpoch: epoch2, signal: sig2 },
    );
    const queuedKey = env.manager.dispatchInput(
      { type: 'keyDown', key: 'a', text: 'a' },
      'tab-1',
      { expectedEpoch: epoch2, signal: sig2 },
    );
    await new Promise((r) => setTimeout(r, 10));

    arbiter.takeover('local-console', { locked: true });
    const [rClick, rKey] = await Promise.all([queuedClick, queuedKey]);
    assert.equal(rClick.ok, false);
    assert.equal(rClick.errorCode, 'STALE_EPOCH');
    assert.equal(rKey.ok, false);
    assert.equal(rKey.errorCode, 'STALE_EPOCH');

    internal.inputRecoveryInFlight.delete('tab-1');
    recoveryGate.resolve({ targetId: 'tab-1', sessionId: 'sid-tab-1' });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(env.getSentMethods(), [], 'Queued inputs cancelled by takeover must never reach CDP WebSocket');
  } finally {
    await env.cleanup();
  }
});

test('ArtifactBackendSupervisor aborts in-flight startup and agent proxy requests with STALE_EPOCH on takeover', async () => {
  const arbiter = new InputArbiter();
  const execGate = createDeferred<{ exitCode: number; stdout: string; stderr: string }>();
  let execCalls = 0;

  // 1. In-flight ensureStarted aborts immediately with STALE_EPOCH on takeover
  const startupSupervisor = new ArtifactBackendSupervisor({
    epochFence: arbiter,
    isContainerOnline: () => true,
    execInContainer: async (cmd) => {
      execCalls += 1;
      if (cmd.includes('setsid')) return await execGate.promise;
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    openGuestTunnel: async () => {
      throw new Error('should not open tunnel after takeover');
    },
  });

  try {
    const epoch0 = arbiter.getSnapshot().epoch;
    const sig0 = arbiter.getEpochSignal();
    const startP = startupSupervisor.ensureStarted(
      'art-fence-1',
      1,
      { entry: 'server.py', runtime: 'python' },
      { expectedEpoch: epoch0, signal: sig0 },
    );
    await new Promise((r) => setTimeout(r, 10));
    arbiter.takeover('local-console', { locked: true });
    await assert.rejects(startP, (err: unknown) => isStaleEpochError(err) && err.code === 'STALE_EPOCH');
    execGate.resolve({ exitCode: 0, stdout: '', stderr: '' });
    await new Promise((r) => setTimeout(r, 10));

    // Stale pre-dispatch stopArtifact also rejects with STALE_EPOCH
    await assert.rejects(
      startupSupervisor.stopArtifact('art-fence-1', { expectedEpoch: epoch0, signal: sig0 }),
      (err: unknown) => isStaleEpochError(err) && err.code === 'STALE_EPOCH',
    );
    assert.ok(execCalls >= 1);
  } finally {
    await startupSupervisor.stopAll();
  }

  // 2. In-flight agent proxyRequest destroys tunnel and responds HTTP 409 STALE_EPOCH immediately,
  //    while an unfenced human request to the same backend still succeeds during HUMAN_TAKEOVER!
  arbiter.handback('local-console');
  const sockets: net.Socket[] = [];
  let holdNextRequest = true;
  const backendServer = createHttpServer((req, res) => {
    if (holdNextRequest && req.url === '/mutate') {
      return; // Hold response headers until takeover aborts the agent call
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>((r) => backendServer.listen(0, '127.0.0.1', () => r()));
  const backendPort = (backendServer.address() as net.AddressInfo).port;

  const proxySupervisor = new ArtifactBackendSupervisor({
    epochFence: arbiter,
    requestTimeoutMs: 5_000,
    responseTimeoutMs: 5_000,
    isContainerOnline: () => true,
    execInContainer: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    openGuestTunnel: async () => {
      const socket = net.createConnection({ host: '127.0.0.1', port: backendPort });
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('error', reject);
      });
      sockets.push(socket);
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  const proxyHttp = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const rawEpoch = req.headers['x-hi0-agent-epoch'];
    const fence =
      typeof rawEpoch === 'string'
        ? { expectedEpoch: Number(rawEpoch), signal: arbiter.getEpochSignal() }
        : undefined;
    void proxySupervisor.proxyRequest(
      req,
      res,
      'art-fence-2',
      1,
      { entry: 'server.py', runtime: 'python' },
      req.url ?? '/',
      fence,
    );
  });
  await new Promise<void>((r) => proxyHttp.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxyHttp.address() as net.AddressInfo).port;

  try {
    const activeEpoch = arbiter.getSnapshot().epoch;
    const inflightFetch = fetch(`http://127.0.0.1:${proxyPort}/mutate`, {
      method: 'POST',
      headers: { 'x-hi0-agent-epoch': String(activeEpoch), 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 100 }),
    });

    // Wait until tunnel is opened and request is in-flight
    const deadline = Date.now() + 1_000;
    while (sockets.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const startedAbortAt = Date.now();
    arbiter.takeover('local-console', { locked: true });

    const abortedRes = await inflightFetch;
    const elapsedMs = Date.now() - startedAbortAt;
    assert.equal(abortedRes.status, 409);
    const body = (await abortedRes.json()) as { ok: boolean; code: string; error: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'STALE_EPOCH');
    assert.ok(elapsedMs < 500, `Expected immediate STALE_EPOCH abort, got ${elapsedMs}ms`);
    assert.equal(sockets.at(-1)?.destroyed, true, 'Upstream tunnel socket must be destroyed immediately');
    assert.equal(proxySupervisor.getStatus('art-fence-2').running, true, 'Healthy backend must remain running for human');

    // Stale pre-dispatch agent request is rejected immediately with 409 STALE_EPOCH
    const preRejected = await fetch(`http://127.0.0.1:${proxyPort}/ok`, {
      headers: { 'x-hi0-agent-epoch': String(activeEpoch) },
    });
    assert.equal(preRejected.status, 409);
    assert.equal(((await preRejected.json()) as { code: string }).code, 'STALE_EPOCH');

    // Unfenced human artifact page request STILL succeeds while HUMAN_TAKEOVER is active
    holdNextRequest = false;
    const humanRes = await fetch(`http://127.0.0.1:${proxyPort}/ok`);
    assert.equal(humanRes.status, 200);
    const humanBody = (await humanRes.json()) as { ok: boolean; path: string };
    assert.equal(humanBody.ok, true);
    assert.equal(humanBody.path, '/ok');
  } finally {
    await proxySupervisor.stopAll();
    proxyHttp.close();
    backendServer.close();
  }
});
