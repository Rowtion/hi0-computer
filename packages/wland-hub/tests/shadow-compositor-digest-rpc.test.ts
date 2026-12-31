import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Worker } from 'node:worker_threads';
import type { HeadlessWindow } from 'wland/headless';
import { InputArbiter } from '../src/arbiter.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { ShadowCompositor } from '../src/shadow-compositor.js';
import type {
  ShadowWorkerDigest,
  ShadowWorkerInboundMessage,
  ShadowWorkerOutboundMessage,
  ShadowWorkerStateSync,
} from '../src/shadow-compositor-protocol.js';
import { attachShadowCompositorWorker } from '../src/shadow-compositor-worker.js';

class MockWorkerPort extends EventEmitter {
  public readonly outbound: ShadowWorkerOutboundMessage[] = [];
  public closedCount = 0;

  postMessage(msg: ShadowWorkerOutboundMessage): void {
    if (this.closedCount > 0) {
      throw new Error('Cannot postMessage after port.close()');
    }
    this.outbound.push(msg);
  }

  close(): void {
    this.closedCount += 1;
  }

  deliver(msg: ShadowWorkerInboundMessage): void {
    this.emit('message', msg);
  }
}

class MockShadowWorker extends EventEmitter {
  public readonly posted: ShadowWorkerInboundMessage[] = [];
  public terminated = 0;

  postMessage(msg: ShadowWorkerInboundMessage): void {
    this.posted.push(msg);
    this.emit('outbound', msg);
  }

  emitWorkerMessage(msg: ShadowWorkerOutboundMessage): void {
    this.emit('message', msg);
  }

  ref(): void {}
  unref(): void {}

  async terminate(): Promise<number> {
    this.terminated += 1;
    return 0;
  }
}

function makeSyncState(commitSeq: number, digest: ShadowWorkerDigest | null = null): ShadowWorkerStateSync {
  return {
    windows: [],
    focused: null,
    activeFocusKey: null,
    activeFocusAppId: null,
    stageSnapshot: { viewport: { width: 1280, height: 800 }, focusedKey: null, commitSeq, windows: [] },
    stripSlots: [],
    manualLayouts: [],
    commitSeq,
    digest,
  };
}

test('60-commit burst with zero digest callers triggers 0 worker digest computations and posts 0 unsolicited digest messages', async () => {
  const port = new MockWorkerPort();
  let onCommitPush: ((seq: number, at: number) => void) | undefined;
  let digestComputations = 0;
  let exportIncludeDigestCalls = 0;
  let commitSeq = 0;

  const fakeEngine = {
    setViewport: () => undefined,
    setExternalTickActive: () => undefined,
    ensureConnected: async () => undefined,
    isConnected: () => true,
    exportWorkerState: (includeDigest: boolean) => {
      if (includeDigest) {
        exportIncludeDigestCalls += 1;
        digestComputations += 1;
      }
      return makeSyncState(commitSeq, includeDigest ? { commitSeq, hash: `h-${commitSeq}` } : null);
    },
    getDesktopFrameDigest: () => {
      digestComputations += 1;
      return { commitSeq, hash: `h-${commitSeq}` };
    },
    windowAction: async () =>
      ({
        key: 'c1s1',
        conn: 1,
        surface: 1,
        title: 'Editor',
        appId: 'code',
        decorated: true,
        minW: 0,
        minH: 0,
        maxW: 0,
        maxH: 0,
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        originX: 0,
        originY: 0,
        z: 1,
        maximized: false,
        fullscreen: false,
        minimized: false,
        hidden: false,
        tiled: 0,
        acked: null,
        focused: true,
      }) satisfies HeadlessWindow,
    disconnect: () => undefined,
  };

  attachShadowCompositorWorker(port, (opts) => {
    onCommitPush = opts.onCommitPush;
    return fakeEngine as unknown as ShadowCompositor;
  });

  port.deliver({
    type: 'connect',
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    viewport: { width: 1280, height: 800 },
    frameIntervalMs: 33,
    timeoutMs: 1000,
    tickActive: false,
  });
  await new Promise((r) => setImmediate(r));

  // Verify setViewport and windowAction do not compute eager digests either
  port.deliver({ type: 'setViewport', width: 1024, height: 768 });
  port.deliver({
    type: 'rpc',
    id: 1,
    op: 'windowAction',
    query: { windowId: 'c1s1' },
    action: 'focus',
    params: {},
  });
  await new Promise((r) => setImmediate(r));

  // Simulate a 60-commit desktop motion burst spanning > 120ms
  for (let i = 1; i <= 60; i += 1) {
    commitSeq = i;
    onCommitPush?.(i, Date.now());
  }
  await new Promise((r) => setTimeout(r, 120));

  const digestMsgs = port.outbound.filter((m) => m.type === 'digest');
  const commitMsgs = port.outbound.filter((m) => m.type === 'commit');
  assert.equal(commitMsgs.length, 60, 'All 60 commit notifications should be forwarded');
  assert.equal(digestComputations, 0, 'Zero digest computations should occur without callers');
  assert.equal(exportIncludeDigestCalls, 0, 'connect/setViewport/windowAction must not compute eager digests');
  assert.equal(digestMsgs.length, 0, 'Zero unsolicited digest messages may be posted to main thread');

  // Now issue an explicit on-demand RPC and verify it computes once and replies with current commitSeq
  port.deliver({ type: 'rpc', id: 2, op: 'getDesktopFrameDigest' });
  await new Promise((r) => setImmediate(r));

  assert.equal(digestComputations, 1);
  const reply = port.outbound.find(
    (m): m is Extract<ShadowWorkerOutboundMessage, { type: 'reply' }> => m.type === 'reply' && m.id === 2,
  );
  assert.ok(reply && reply.ok);
  assert.deepEqual(reply.result, { commitSeq: 60, hash: 'h-60' });

  port.deliver({ type: 'disconnect' });
});

test('getDesktopFrameDigestAsync caches by commitSeq, coalesces concurrent RPCs, invalidates on commit/viewport/teardown, and sync helper coalesces refreshDigest', async () => {
  const mockWorker = new MockShadowWorker();
  let digestRpcCount = 0;
  let refreshDigestCount = 0;
  let workerCommitSeq = 1;
  let workerHashSuffix = 'v1';
  const pendingDigestReplies: Array<() => void> = [];
  let holdDigestReplies = false;

  mockWorker.on('outbound', (msg: ShadowWorkerInboundMessage) => {
    if (msg.type === 'connect') {
      queueMicrotask(() => {
        mockWorker.emitWorkerMessage({
          type: 'synced',
          state: makeSyncState(workerCommitSeq, null),
        });
      });
    } else if (msg.type === 'rpc' && msg.op === 'getDesktopFrameDigest') {
      digestRpcCount += 1;
      const replySeq = workerCommitSeq;
      const replyHash = `sha256-${replySeq}-${workerHashSuffix}`;
      const sendReply = () => {
        mockWorker.emitWorkerMessage({
          type: 'reply',
          id: msg.id,
          ok: true,
          result: { commitSeq: replySeq, hash: replyHash },
        });
      };
      if (holdDigestReplies) {
        pendingDigestReplies.push(sendReply);
      } else {
        queueMicrotask(sendReply);
      }
    } else if (msg.type === 'refreshDigest') {
      refreshDigestCount += 1;
    }
  });

  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    idleDisconnectMs: 0,
    workerUrl: new URL('file:///mock-digest-worker.js'),
    createWorker: () => mockWorker as unknown as Worker,
  });

  try {
    await shadow.ensureConnected(2000);
    assert.equal(shadow.getCommitSeq(), 1);

    // 1. Two simultaneous requests on a cache miss issue only one worker RPC
    holdDigestReplies = true;
    const p1 = shadow.getDesktopFrameDigestAsync();
    const p2 = shadow.getDesktopFrameDigestAsync();
    assert.equal(digestRpcCount, 1, 'Simultaneous digest requests must coalesce into one worker RPC');
    assert.equal(pendingDigestReplies.length, 1);
    pendingDigestReplies.shift()!();
    const [d1, d2] = await Promise.all([p1, p2]);
    assert.deepEqual(d1, { commitSeq: 1, hash: 'sha256-1-v1' });
    assert.deepEqual(d2, d1);
    holdDigestReplies = false;

    // 2. Repeated call without an intervening commit hits cache with 0 additional RPCs
    const d3 = await shadow.getDesktopFrameDigestAsync();
    assert.deepEqual(d3, d1);
    assert.equal(digestRpcCount, 1);
    // Sync helper also returns cached digest without posting refreshDigest
    assert.deepEqual(shadow.getDesktopFrameDigest(), d1);
    assert.equal(refreshDigestCount, 0);

    // 3. Advancing commitSeq invalidates cache and triggers a fresh RPC
    workerCommitSeq = 2;
    mockWorker.emitWorkerMessage({ type: 'commit', commitSeq: 2, at: Date.now() });
    const d4 = await shadow.getDesktopFrameDigestAsync();
    assert.ok(d4 && d4.commitSeq >= 2);
    assert.deepEqual(d4, { commitSeq: 2, hash: 'sha256-2-v1' });
    assert.equal(digestRpcCount, 2);

    // 4. Viewport change invalidates cache even when commitSeq stays at 2
    workerHashSuffix = 'resized';
    assert.equal(shadow.setViewport(1024, 640), true);
    const d5 = await shadow.getDesktopFrameDigestAsync();
    assert.deepEqual(d5, { commitSeq: 2, hash: 'sha256-2-resized' });
    assert.equal(digestRpcCount, 3);

    // 5. Synchronous getDesktopFrameDigest() triggers at most one coalesced refreshDigest when stale
    workerCommitSeq = 3;
    mockWorker.emitWorkerMessage({ type: 'commit', commitSeq: 3, at: Date.now() });
    assert.equal(shadow.getDesktopFrameDigest(), null);
    assert.equal(shadow.getDesktopFrameDigest(), null);
    assert.equal(refreshDigestCount, 1, 'Repeated stale sync calls must coalesce into one refreshDigest');
    mockWorker.emitWorkerMessage({
      type: 'digest',
      digest: { commitSeq: 3, hash: 'sha256-3-pushed' },
    });
    assert.deepEqual(shadow.getDesktopFrameDigest(), { commitSeq: 3, hash: 'sha256-3-pushed' });
    assert.equal(refreshDigestCount, 1);

    // 6. Disconnect invalidates cache and returns null
    shadow.disconnect();
    assert.equal(await shadow.getDesktopFrameDigestAsync(), null);
    assert.equal(shadow.getDesktopFrameDigest(), null);
  } finally {
    shadow.disconnect();
  }
});

test('worker-side getDesktopFrameDigest RPC performs only one headless.screenshot({ scale: 0.25 }) for repeated calls at the same commitSeq', async () => {
  const port = new MockWorkerPort();
  let screenshotCalls = 0;
  const scales: number[] = [];
  let onHeadlessEvent: ((ev: { type: string }) => void) | undefined;

  attachShadowCompositorWorker(port, (opts) => {
    return new ShadowCompositor({
      ...opts,
      disableWorker: true,
      createHeadlessFn: async (hlOpts) => {
        onHeadlessEvent = hlOpts.onEvent as unknown as (ev: { type: string }) => void;
        queueMicrotask(() => {
          onHeadlessEvent?.({ type: 'synced' });
        });
        return {
          windows: () => [],
          focused: () => null,
          tick: () => undefined,
          setOutput: () => undefined,
          dispose: () => undefined,
          screenshot: (sOpts?: { scale?: number }) => {
            screenshotCalls += 1;
            scales.push(sOpts?.scale ?? 1);
            return { width: 2, height: 1, data: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]) };
          },
        } as unknown as Awaited<ReturnType<NonNullable<ConstructorParameters<typeof ShadowCompositor>[0]['createHeadlessFn']>>>;
      },
    });
  });

  port.deliver({
    type: 'connect',
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    viewport: { width: 1280, height: 800 },
    frameIntervalMs: 33,
    timeoutMs: 1000,
    tickActive: false,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(screenshotCalls, 0, 'connect must not call headless.screenshot');

  // Fire a Wayland commit
  onHeadlessEvent?.({ type: 'commit' });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(screenshotCalls, 0, 'commit must not trigger background headless.screenshot');

  // Request digest twice without an intervening commit
  port.deliver({ type: 'rpc', id: 10, op: 'getDesktopFrameDigest' });
  port.deliver({ type: 'rpc', id: 11, op: 'getDesktopFrameDigest' });
  await new Promise((r) => setImmediate(r));

  assert.equal(screenshotCalls, 1, 'Repeated digest RPCs at same commitSeq must screenshot once');
  assert.deepEqual(scales, [0.25]);
  const r10 = port.outbound.find(
    (m): m is Extract<ShadowWorkerOutboundMessage, { type: 'reply' }> => m.type === 'reply' && m.id === 10,
  );
  const r11 = port.outbound.find(
    (m): m is Extract<ShadowWorkerOutboundMessage, { type: 'reply' }> => m.type === 'reply' && m.id === 11,
  );
  assert.ok(r10?.ok && r11?.ok);
  assert.deepEqual(r10.result, r11.result);
  assert.equal((r10.result as ShadowWorkerDigest).commitSeq, 1);

  port.deliver({ type: 'disconnect' });
});

test('mcp-runtime.getDesktopFrameSignature awaits async digest RPC and degrades safely to unavailable on RPC failure', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-digest-rpc-mcp-'));
  try {
    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    let shouldReject = false;
    let asyncCalls = 0;

    const fakeShadow = {
      isConnected: () => true,
      windows: () => [{ key: 'w1', minimized: false, width: 1280, height: 800 }],
      getDesktopFrameDigestAsync: async () => {
        asyncCalls += 1;
        if (shouldReject) {
          throw new Error('ShadowCompositor worker RPC timed out');
        }
        return { commitSeq: 42, hash: 'abc123' };
      },
      getDesktopFrameDigest: () => {
        throw new Error('sync getDesktopFrameDigest should not be used when async RPC is available');
      },
    };

    const runtime = createMcpRuntime({
      arbiter,
      workspaceDir: tmp,
      shadow: fakeShadow as unknown as ShadowCompositor,
    });

    try {
      assert.deepEqual(await runtime.getDesktopFrameSignature(), {
        status: 'ok',
        commitSeq: 42,
        hash: 'abc123',
      });
      assert.equal(asyncCalls, 1);

      shouldReject = true;
      assert.deepEqual(await runtime.getDesktopFrameSignature(), { status: 'unavailable' });
      assert.equal(asyncCalls, 2);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
