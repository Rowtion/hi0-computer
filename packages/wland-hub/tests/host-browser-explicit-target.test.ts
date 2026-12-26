import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HostBrowserBinary, LaunchedHostBrowser } from '../src/host-browser-launcher.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';

interface MockTargetState {
  targetId: string;
  sessionId: string;
  title: string;
  url: string;
}

interface MockCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

async function createMockCdpHarness(initialTabCount = 2) {
  const targets = new Map<string, MockTargetState>();
  const sessionToTarget = new Map<string, string>();
  const commands: MockCommand[] = [];
  let nextTabNum = 1;
  let activeSocket: WebSocket | null = null;
  let stallGetTargets = false;
  let failNextInputOnSession: {
    sessionId: string;
    errorMessage: string;
    closeTargetOnFail?: boolean;
    reattachSessionId?: string;
  } | null = null;

  const addTarget = (opts?: { targetId?: string; sessionId?: string; url?: string; title?: string }) => {
    const num = nextTabNum++;
    const targetId = opts?.targetId ?? `tab-${num}`;
    const sessionId = opts?.sessionId ?? `sess-${num}`;
    const url = opts?.url ?? `https://example.test/page-${num}`;
    const title = opts?.title ?? `Page ${num}`;
    const state: MockTargetState = { targetId, sessionId, title, url };
    targets.set(targetId, state);
    sessionToTarget.set(sessionId, targetId);
    return state;
  };

  for (let i = 0; i < initialTabCount; i += 1) {
    addTarget();
  }

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  wss.on('connection', (ws) => {
    activeSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as MockCommand;
      commands.push(msg);

      const sendOk = (result: Record<string, unknown> = {}) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id: msg.id, result }));
        }
      };
      const sendErr = (code: number, message: string) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id: msg.id, error: { code, message } }));
        }
      };

      if (msg.method === 'Browser.getVersion') {
        sendOk({ userAgent: 'Mozilla/5.0 HeadlessChrome/159.0.0.0 Safari/537.36' });
        return;
      }

      if (msg.method === 'Target.getTargets') {
        if (stallGetTargets) {
          return;
        }
        sendOk({
          targetInfos: [...targets.values()].map((t) => ({
            targetId: t.targetId,
            type: 'page',
            title: t.title,
            url: t.url,
          })),
        });
        return;
      }

      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? '');
        const t = targets.get(tid);
        if (!t) {
          sendErr(-32000, `Target ${tid} not found`);
          return;
        }
        sendOk({ sessionId: t.sessionId });
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: t.sessionId,
              waitingForDebugger: false,
              targetInfo: {
                targetId: t.targetId,
                type: 'page',
                title: t.title,
                url: t.url,
              },
            },
          }),
        );
        return;
      }

      if (msg.method === 'Target.createTarget') {
        const url = typeof msg.params?.url === 'string' ? msg.params.url : 'about:blank';
        const created = addTarget({ url, title: '' });
        sendOk({ targetId: created.targetId });
        ws.send(
          JSON.stringify({
            method: 'Target.targetCreated',
            params: {
              targetInfo: {
                targetId: created.targetId,
                type: 'page',
                title: created.title,
                url: created.url,
              },
            },
          }),
        );
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: created.sessionId,
              waitingForDebugger: false,
              targetInfo: {
                targetId: created.targetId,
                type: 'page',
                title: created.title,
                url: created.url,
              },
            },
          }),
        );
        return;
      }

      if (msg.method === 'Target.closeTarget') {
        const tid = String(msg.params?.targetId ?? '');
        const removed = targets.get(tid);
        if (removed) {
          targets.delete(tid);
          sessionToTarget.delete(removed.sessionId);
        }
        sendOk({ success: true });
        return;
      }

      if (
        (msg.method === 'Input.dispatchMouseEvent' || msg.method === 'Input.dispatchKeyEvent') &&
        failNextInputOnSession &&
        msg.sessionId === failNextInputOnSession.sessionId
      ) {
        const cfg = failNextInputOnSession;
        failNextInputOnSession = null;
        const tid = sessionToTarget.get(cfg.sessionId);
        if (cfg.closeTargetOnFail && tid) {
          targets.delete(tid);
          sessionToTarget.delete(cfg.sessionId);
        } else if (cfg.reattachSessionId && tid) {
          const state = targets.get(tid);
          if (state) {
            sessionToTarget.delete(state.sessionId);
            state.sessionId = cfg.reattachSessionId;
            sessionToTarget.set(cfg.reattachSessionId, tid);
          }
        }
        sendErr(-32000, cfg.errorMessage);
        return;
      }

      if (msg.method === 'Runtime.evaluate') {
        const tid = msg.sessionId ? sessionToTarget.get(msg.sessionId) : null;
        sendOk({ result: { value: { targetId: tid, linkUrl: '', selectionText: '', isEditable: false } } });
        return;
      }

      if (msg.method === 'Page.captureScreenshot') {
        sendOk({ data: Buffer.from('fake-png').toString('base64') });
        return;
      }

      if (msg.method === 'Page.navigate') {
        sendOk({ frameId: `frame-${msg.sessionId ?? 'none'}` });
        return;
      }

      if (msg.method === 'Page.getNavigationHistory') {
        sendOk({
          currentIndex: 1,
          entries: [
            { id: 1, url: 'https://example.test/prev', title: 'Prev' },
            { id: 2, url: 'https://example.test/curr', title: 'Curr' },
          ],
        });
        return;
      }

      sendOk({});
    });
  });

  const dir = mkdtempSync(join(tmpdir(), 'hi0-hb-explicit-'));
  const fakeBinary: HostBrowserBinary = {
    path: '/mock/chromium',
    name: 'Mock Chromium',
    kind: 'chromium',
    source: 'env',
  };

  let alive = false;
  const manager = new HostBrowserManager({
    profileDir: join(dir, 'profile'),
    downloadsDir: join(dir, 'downloads'),
    spaceDir: join(dir, 'space'),
    egressBrowserPort: 19999,
    binary: fakeBinary,
    launchImpl: async (): Promise<LaunchedHostBrowser> => {
      alive = true;
      const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
      return {
        binary: fakeBinary,
        pid: 424242,
        wsUrl: `ws://127.0.0.1:${port}`,
        debugPort: port,
        profileDir: join(dir, 'profile'),
        process: {} as unknown as LaunchedHostBrowser['process'],
        isAlive: () => alive,
        stop: async () => {
          alive = false;
          for (const listener of exitListeners) listener(0, null);
        },
        onExit: (cb) => {
          exitListeners.add(cb);
          return () => exitListeners.delete(cb);
        },
      };
    },
  });

  try {
    await manager.ensureStarted();
    await manager.listTabs();
  } catch (err) {
    await manager.stop().catch(() => undefined);
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  const cleanup = async () => {
    await manager.stop().catch(() => undefined);
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    manager,
    targets,
    sessionToTarget,
    commands,
    addTarget,
    setStallGetTargets: (v: boolean) => {
      stallGetTargets = v;
    },
    setFailNextInputOnSession: (cfg: typeof failNextInputOnSession) => {
      failNextInputOnSession = cfg;
    },
    emitEvent: (method: string, params: Record<string, unknown>) => {
      if (activeSocket && activeSocket.readyState === activeSocket.OPEN) {
        activeSocket.send(JSON.stringify({ method, params }));
      }
    },
    cleanup,
  };
}

test('cdpCommand and cdpBatch reject closed or unknown explicit targets without touching other open tabs', async () => {
  const h = await createMockCdpHarness(2);
  try {
    // Close tab-2 while tab-1 remains open and active
    await h.manager.closeTab('tab-2');
    const before = h.commands.length;

    const cmdRes = await h.manager.cdpCommand(
      'Runtime.evaluate',
      { expression: '1 + 1', returnByValue: true },
      'tab-2',
    );
    assert.equal(cmdRes.ok, false);
    assert.equal(cmdRes.targetId, 'tab-2');
    assert.equal(cmdRes.error, 'Browser tab tab-2 not found');

    const batchRes = await h.manager.cdpBatch(
      [
        { method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true } },
        { method: 'Page.reload', params: {} },
      ],
      'tab-unknown',
    );
    assert.equal(batchRes.ok, false);
    assert.equal(batchRes.targetId, 'tab-unknown');
    assert.equal(batchRes.error, 'Browser tab tab-unknown not found');

    const emitted = h.commands.slice(before);
    assert.equal(
      emitted.filter((c) => c.sessionId === 'sess-1').length,
      0,
      'must never send CDP commands to tab-1 session when explicit target is closed/unknown',
    );
    assert.equal(
      emitted.filter((c) => c.method === 'Target.createTarget').length,
      0,
      'must never create about:blank for explicit closed/unknown target',
    );
  } finally {
    await h.cleanup();
  }
});

test('closingTargets rejects explicit targets immediately without querying Target.getTargets', async () => {
  const h = await createMockCdpHarness(2);
  try {
    const closingTargets = (h.manager as unknown as { closingTargets: Set<string> }).closingTargets;
    closingTargets.add('tab-2');
    const before = h.commands.length;

    const cmdRes = await h.manager.cdpCommand('Runtime.evaluate', { expression: '1' }, 'tab-2');
    assert.equal(cmdRes.ok, false);
    assert.equal(cmdRes.targetId, 'tab-2');
    assert.equal(cmdRes.error, 'Browser tab tab-2 not found');

    const navRes = await h.manager.navigate('tab-2', 'https://example.test/blocked');
    assert.equal(navRes.ok, false);
    assert.equal(navRes.error, 'Browser tab tab-2 not found');

    const emitted = h.commands.slice(before);
    assert.equal(
      emitted.filter((c) => c.method === 'Target.getTargets').length,
      0,
      'closingTargets must reject immediately before reconciliation',
    );
    assert.equal(emitted.filter((c) => c.sessionId === 'sess-1').length, 0);
  } finally {
    await h.cleanup();
  }
});

test('newly opened tab absent from local tabs map resolves after one reconciliation pass', async () => {
  const h = await createMockCdpHarness(1);
  try {
    // Simulate Chrome having created tab-new before Target.targetCreated reached HostBrowserManager
    const newTab = h.addTarget({
      targetId: 'tab-new',
      sessionId: 'sess-new',
      url: 'https://example.test/fresh',
      title: 'Fresh Tab',
    });
    assert.equal(h.manager.hasTrackedTarget(newTab.targetId), false);

    // Trigger Target.attachedToTarget shortly after Target.getTargets reconciles it,
    // or let waitForTargetSession fall back to Target.attachToTarget.
    // Emit Target.attachedToTarget right after reconciliation via a tiny delay so test stays fast.
    setTimeout(() => {
      h.emitEvent('Target.attachedToTarget', {
        sessionId: newTab.sessionId,
        waitingForDebugger: false,
        targetInfo: {
          targetId: newTab.targetId,
          type: 'page',
          title: newTab.title,
          url: newTab.url,
        },
      });
    }, 30);

    const before = h.commands.length;
    const cmdRes = await h.manager.cdpCommand<{ result?: { value?: { targetId?: string } } }>(
      'Runtime.evaluate',
      { expression: 'window.location.href', returnByValue: true },
      newTab.targetId,
    );
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.targetId, newTab.targetId);
    assert.equal(cmdRes.sessionId, newTab.sessionId);
    assert.equal(cmdRes.result?.result?.value?.targetId, newTab.targetId);

    const emitted = h.commands.slice(before);
    assert.equal(
      emitted.filter((c) => c.method === 'Target.getTargets').length,
      1,
      'should reconcile once to discover newly created target',
    );
    assert.equal(
      emitted.filter((c) => c.sessionId === 'sess-1' && c.method === 'Runtime.evaluate').length,
      0,
    );
  } finally {
    await h.cleanup();
  }
});

test('navigate, history, inspectContext, and captureScreenshot reject closed explicit targets without mutating active tab', async () => {
  const h = await createMockCdpHarness(2);
  try {
    await h.manager.closeTab('tab-2');
    const before = h.commands.length;

    const navRes = await h.manager.navigate('tab-2', 'https://example.test/new-url');
    assert.equal(navRes.ok, false);
    assert.equal(navRes.tabId, 'tab-2');
    assert.equal(navRes.error, 'Browser tab tab-2 not found');

    const histRes = await h.manager.history('tab-2', 'back');
    assert.equal(histRes.ok, false);
    assert.equal(histRes.error, 'Browser tab tab-2 not found');

    const inspectRes = await h.manager.inspectContext('tab-2', 50, 50);
    assert.equal(inspectRes.ok, false);
    assert.equal(inspectRes.error, 'Browser tab tab-2 not found');

    const shotRes = await h.manager.captureScreenshot('tab-2');
    assert.equal(shotRes.ok, false);
    assert.equal(shotRes.targetId, 'tab-2');
    assert.equal(shotRes.error, 'Browser tab tab-2 not found');

    const emitted = h.commands.slice(before);
    assert.equal(
      emitted.filter((c) => c.sessionId === 'sess-1').length,
      0,
      'must never execute navigate/history/inspectContext/captureScreenshot on active tab-1',
    );
  } finally {
    await h.cleanup();
  }
});

test('dispatchInput rejects closed explicit targets and aborts stale-session recovery when explicit target closes mid-flight', async () => {
  const h = await createMockCdpHarness(2);
  try {
    // 1. Mid-flight close during sendInputWithRecovery on explicit tab-2:
    // Simulate Input.dispatchMouseEvent failing with "Target closed" and tab-2 disappearing on Chrome side
    // BEFORE Target.targetDestroyed arrives locally.
    h.setFailNextInputOnSession({
      sessionId: 'sess-2',
      errorMessage: 'Target closed',
      closeTargetOnFail: true,
    });
    const beforeMidFlight = h.commands.length;
    const midFlightRes = await h.manager.dispatchInput(
      { type: 'mousePressed', x: 100, y: 120, button: 'left', clickCount: 1 },
      'tab-2',
    );
    assert.equal(midFlightRes.ok, false);
    assert.equal(midFlightRes.error, 'Browser tab tab-2 not found');

    const emittedMidFlight = h.commands.slice(beforeMidFlight);
    assert.equal(
      emittedMidFlight.filter(
        (c) =>
          c.sessionId === 'sess-1' &&
          (c.method === 'Input.dispatchMouseEvent' || c.method === 'Input.dispatchKeyEvent'),
      ).length,
      0,
      'stale-session retry must never replay mouse/key input on tab-1',
    );

    // 2. Subsequent explicit dispatchInput to already-closed tab-2 also fails cleanly without touching tab-1
    const beforeClosed = h.commands.length;
    const closedKeyRes = await h.manager.dispatchInput(
      { type: 'keyDown', key: 'a', code: 'KeyA' },
      'tab-2',
    );
    assert.equal(closedKeyRes.ok, false);
    assert.equal(closedKeyRes.error, 'Browser tab tab-2 not found');

    const emittedClosed = h.commands.slice(beforeClosed);
    assert.equal(
      emittedClosed.filter((c) => c.sessionId === 'sess-1').length,
      0,
      'closed explicit target input must not send anything to tab-1',
    );
  } finally {
    await h.cleanup();
  }
});

test('dispatchInput stale-session recovery still succeeds on the same explicit target when target remains open', async () => {
  const h = await createMockCdpHarness(2);
  try {
    h.setFailNextInputOnSession({
      sessionId: 'sess-2',
      errorMessage: 'Session with given id not found',
      reattachSessionId: 'sess-2-reattached',
    });

    // Simulate auto-attach completing quickly after recovery clears stale session
    setTimeout(() => {
      h.emitEvent('Target.attachedToTarget', {
        sessionId: 'sess-2-reattached',
        waitingForDebugger: false,
        targetInfo: {
          targetId: 'tab-2',
          type: 'page',
          title: 'Page 2',
          url: 'https://example.test/page-2',
        },
      });
    }, 30);

    const before = h.commands.length;
    const res = await h.manager.dispatchInput(
      { type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 },
      'tab-2',
    );
    assert.equal(res.ok, true);

    const emitted = h.commands.slice(before);
    assert.ok(
      emitted.some(
        (c) => c.method === 'Input.dispatchMouseEvent' && c.sessionId === 'sess-2-reattached',
      ),
      'should retry on reattached session for tab-2',
    );
    assert.equal(
      emitted.filter(
        (c) => c.method === 'Input.dispatchMouseEvent' && c.sessionId === 'sess-1',
      ).length,
      0,
      'must not replay on tab-1',
    );
  } finally {
    await h.cleanup();
  }
});

test('reconciliation refresh for missing explicit target respects caller timeoutMs budget', async () => {
  const h = await createMockCdpHarness(1);
  try {
    h.setStallGetTargets(true);

    const startCmd = Date.now();
    const cmdRes = await h.manager.cdpCommand(
      'Runtime.evaluate',
      { expression: '1' },
      'missing-tab',
      { timeoutMs: 80 },
    );
    const elapsedCmd = Date.now() - startCmd;
    assert.equal(cmdRes.ok, false);
    assert.equal(cmdRes.targetId, 'missing-tab');
    assert.ok(
      elapsedCmd < 600,
      `expected cdpCommand reconciliation to respect 80ms timeout, took ${elapsedCmd}ms`,
    );

    const startBatch = Date.now();
    const batchRes = await h.manager.cdpBatch(
      [{ method: 'Runtime.evaluate', params: { expression: '1' } }],
      'missing-tab',
      { timeoutMs: 80 },
    );
    const elapsedBatch = Date.now() - startBatch;
    assert.equal(batchRes.ok, false);
    assert.equal(batchRes.targetId, 'missing-tab');
    assert.ok(
      elapsedBatch < 600,
      `expected cdpBatch reconciliation to respect 80ms timeout, took ${elapsedBatch}ms`,
    );
  } finally {
    await h.cleanup();
  }
});

test('implicit active-tab fallback works for undefined, empty, and whitespace targetId and creates about:blank when zero tabs exist', async () => {
  const h = await createMockCdpHarness(1);
  try {
    // 1. Omitted, empty, and whitespace-only targetId all target activeTabId (tab-1)
    const rUndef = await h.manager.cdpCommand('Runtime.evaluate', { expression: '1' });
    assert.equal(rUndef.ok, true);
    assert.equal(rUndef.targetId, 'tab-1');

    const rEmpty = await h.manager.cdpBatch(
      [{ method: 'Runtime.evaluate', params: { expression: '1' } }],
      '',
    );
    assert.equal(rEmpty.ok, true);
    assert.equal(rEmpty.targetId, 'tab-1');

    const rSpace = await h.manager.dispatchInput(
      { type: 'keyDown', key: 'Enter', code: 'Enter' },
      '   ',
    );
    assert.equal(rSpace.ok, true);

    // 2. When zero tabs exist, implicit call creates about:blank
    h.targets.clear();
    h.sessionToTarget.clear();
    h.emitEvent('Target.targetDestroyed', { targetId: 'tab-1' });
    await new Promise((r) => setTimeout(r, 25));

    const beforeCreate = h.commands.length;
    const createdCmd = await h.manager.cdpCommand('Runtime.evaluate', { expression: '1' });
    assert.equal(createdCmd.ok, true);
    assert.ok(createdCmd.targetId && createdCmd.targetId !== 'tab-1');

    const emitted = h.commands.slice(beforeCreate);
    assert.ok(
      emitted.some(
        (c) => c.method === 'Target.createTarget' && c.params?.url === 'about:blank',
      ),
      'implicit path should create about:blank when zero tabs exist',
    );
  } finally {
    await h.cleanup();
  }
});
