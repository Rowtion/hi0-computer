import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import {
  createStageVisionLeaseRunner,
  raceWithTimeout,
  withTimeoutOrNull,
} from '../src/async-timeout.js';
import { createLiveReflexActuators, evalCdpJson } from '../src/managed-live-reflex.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';
import type { CdpCommandResult } from '../src/vm-driver.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-live-rel-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  return new Promise((resolveWait, rejectWait) => {
    const tick = () => {
      if (predicate()) {
        resolveWait();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        rejectWait(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('live reliability: timeouts, guarded races, and vision lease recovery', () => {
  it('raceWithTimeout clears timers on early settlement and suppresses late rejections without unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // 1. Early resolution clears timer immediately
      const startedEarly = Date.now();
      const fast = await raceWithTimeout(Promise.resolve('ok'), 5_000);
      assert.deepEqual(fast, { status: 'resolved', value: 'ok' });
      assert.ok(Date.now() - startedEarly < 500);

      // 2. Early rejection is captured as status='rejected'
      const rejectedEarly = await raceWithTimeout(
        Promise.reject(new Error('boom-early')),
        5_000,
      );
      assert.equal(rejectedEarly.status, 'rejected');

      // 3. Late rejection after timeout invokes onLateRejection and emits zero unhandledRejections
      const lateErrors: unknown[] = [];
      let rejectLater!: (err: Error) => void;
      const slowOp = new Promise<string>((_res, rej) => {
        rejectLater = rej;
      });
      const timedOut = await raceWithTimeout(slowOp, 30, {
        onLateRejection: (err) => lateErrors.push(err),
      });
      assert.deepEqual(timedOut, { status: 'timed_out' });

      rejectLater(new Error('CDP target closed after timeout'));
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(lateErrors.length, 1);
      assert.match(String(lateErrors[0]), /CDP target closed after timeout/);
      assert.equal(unhandled.length, 0);

      // 4. withTimeoutOrNull returns null on hung promise
      const hung = await withTimeoutOrNull(new Promise<string>(() => {}), 25);
      assert.equal(hung, null);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('evalCdpJson returns null within timeout budget when Runtime.evaluate never resolves', async () => {
    const started = Date.now();
    const res = await evalCdpJson<{ title: string }>(
      async <R = unknown>(method: string): Promise<CdpCommandResult<R>> => {
        assert.equal(method, 'Runtime.evaluate');
        return new Promise<CdpCommandResult<R>>(() => {
          // Never resolves (simulates frozen renderer or unresolved page promise)
        });
      },
      'new Promise(() => {})',
      'target_hung',
      60,
    );
    const elapsed = Date.now() - started;
    assert.equal(res, null);
    assert.ok(elapsed < 400, `expected evalCdpJson to return within timeout budget, took ${elapsed}ms`);
  });

  it('createLiveReflexActuators().openUrlOrApp() emits zero unhandledRejection when Page.navigate rejects after 750ms across all three call sites', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };

    try {
      // Call site 1: reusable blank target fast navigate (650ms race timer, rejects at 750ms)
      const reflexSite1 = createLiveReflexActuators({
        cdpEvalTimeoutMs: 50,
        vm: {
          launchApp: async () => ({ ok: true }),
          cdpTargets: async () => [
            { targetId: 't_blank_1', type: 'page', title: 'New Tab', url: 'about:blank' },
          ],
          cdpCommand: async <T = unknown>(method: string): Promise<CdpCommandResult<T>> => {
            if (method === 'Page.navigate') {
              return new Promise<CdpCommandResult<T>>((_resolve, reject) => {
                setTimeout(() => reject(new Error('CDP target closed during Page.navigate')), 750);
              });
            }
            if (method === 'Runtime.evaluate') {
              return { ok: true, result: { result: { value: null } } as T };
            }
            return { ok: true, result: {} as T };
          },
        },
      });

      const res1 = await reflexSite1.openUrlOrApp({
        sessionId: 'sess_site_1',
        url: 'https://example.com',
      });
      assert.equal(res1.ok, true);

      // Call site 2: non-blank primary target with Target.createTarget failing -> Page.navigate fallback (650ms timer, rejects at 750ms)
      const reflexSite2 = createLiveReflexActuators({
        cdpEvalTimeoutMs: 50,
        vm: {
          launchApp: async () => ({ ok: true }),
          cdpTargets: async () => [
            { targetId: 't_existing_2', type: 'page', title: 'Existing', url: 'https://news.ycombinator.com/' },
          ],
          cdpCommand: async <T = unknown>(method: string): Promise<CdpCommandResult<T>> => {
            if (method === 'Target.createTarget') {
              return { ok: false, error: 'unsupported' };
            }
            if (method === 'Page.navigate') {
              return new Promise<CdpCommandResult<T>>((_resolve, reject) => {
                setTimeout(() => reject(new Error('CDP target closed during fallback Page.navigate')), 750);
              });
            }
            if (method === 'Runtime.evaluate') {
              return { ok: true, result: { result: { value: null } } as T };
            }
            return { ok: true, result: {} as T };
          },
        },
      });

      const res2 = await reflexSite2.openUrlOrApp({
        sessionId: 'sess_site_2',
        url: 'https://example.org',
      });
      assert.equal(res2.ok, true);

      // Call site 3: navigateTargetInPlace during SERP penetration (750ms timer, rejects at 850ms)
      let navigateCalls = 0;
      const reflexSite3 = createLiveReflexActuators({
        cdpEvalTimeoutMs: 50,
        vm: {
          launchApp: async () => ({ ok: true }),
          cdpTargets: async () => [
            { targetId: 't_serp_3', type: 'page', title: 'New Tab', url: 'about:blank' },
          ],
          cdpCommand: async <T = unknown>(method: string): Promise<CdpCommandResult<T>> => {
            if (method === 'Page.navigate') {
              navigateCalls += 1;
              if (navigateCalls === 1) {
                return { ok: true, result: {} as T };
              }
              return new Promise<CdpCommandResult<T>>((_resolve, reject) => {
                setTimeout(() => reject(new Error('CDP target closed during SERP penetration')), 850);
              });
            }
            if (method === 'Runtime.evaluate') {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      readyState: 'complete',
                      url: 'https://duckduckgo.com/?q=test+query',
                      title: 'test query at DuckDuckGo',
                      headings: ['Top Result'],
                      topItems: ['Top Result'],
                      organicLinks: ['https://example.com/article'],
                      textPreview: 'Top Result preview text',
                    },
                  },
                } as T,
              };
            }
            return { ok: true, result: {} as T };
          },
        },
      });

      const res3 = await reflexSite3.openUrlOrApp({
        sessionId: 'sess_site_3',
        query: 'test query',
      });
      assert.equal(res3.ok, true);
      assert.ok(navigateCalls >= 2, 'expected SERP penetration to invoke navigateTargetInPlace');

      // Wait past all late rejection timers (750ms / 850ms)
      await new Promise((r) => setTimeout(r, 950));

      assert.equal(
        unhandled.length,
        0,
        `expected zero unhandledRejection events, got: ${JSON.stringify(unhandled.map(String))}`,
      );
      assert.ok(
        warnings.some((w) => w.includes('late Page.navigate rejection') && w.includes('t_blank_1')),
        'expected diagnostic warning for site 1 late rejection',
      );
      assert.ok(
        warnings.some((w) => w.includes('late Page.navigate rejection') && w.includes('t_existing_2')),
        'expected diagnostic warning for site 2 late rejection',
      );
      assert.ok(
        warnings.some((w) => w.includes('late Page.navigate rejection') && w.includes('t_serp_3')),
        'expected diagnostic warning for site 3 late rejection',
      );
    } finally {
      console.warn = origWarn;
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('createStageVisionLeaseRunner coalesces repeated force=true calls into at most 1 active + 1 rerun and auto-expires stalled leases', async () => {
    // 1. Coalescing test: 1 active capture + 4 concurrent force=true calls -> total 2 executions
    let activeCaptures = 0;
    let maxConcurrent = 0;
    let totalExecutions = 0;
    let releaseFirst!: () => void;

    const runner = createStageVisionLeaseRunner({
      leaseTimeoutMs: 500,
      canRun: () => true,
      execute: async () => {
        totalExecutions += 1;
        activeCaptures += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCaptures);
        try {
          if (totalExecutions === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          } else {
            await new Promise((r) => setTimeout(r, 15));
          }
          return true;
        } finally {
          activeCaptures -= 1;
        }
      },
    });

    const first = runner.run(false);
    // Repeatedly trigger force=true while first capture is still in flight
    const forced1 = runner.run(true);
    const forced2 = runner.run(true);
    const forced3 = runner.run(true);
    const forced4 = runner.run(true);
    // Non-forced scheduled tick while in flight should be dropped immediately
    const dropped = await runner.run(false);
    assert.equal(dropped, false);

    releaseFirst();
    const results = await Promise.all([first, forced1, forced2, forced3, forced4]);
    assert.deepEqual(results, [true, true, true, true, true]);
    assert.equal(maxConcurrent, 1, 'must never overlap concurrent vision captures');
    assert.equal(totalExecutions, 2, 'must execute at most 1 active capture + 1 coalesced rerun');

    // 2. Watchdog expiry test: stalled lease auto-expires and late completion does not clobber newer lease
    let nowMs = 1_000;
    let resolveStalled!: (v: boolean) => void;
    let resolveSecond!: (v: boolean) => void;
    let watchdogCalls = 0;

    const watchdogRunner = createStageVisionLeaseRunner({
      leaseTimeoutMs: 200,
      now: () => nowMs,
      canRun: () => true,
      execute: async () => {
        watchdogCalls += 1;
        if (watchdogCalls === 1) {
          return new Promise<boolean>((resolve) => {
            resolveStalled = resolve;
          });
        }
        if (watchdogCalls === 2) {
          return new Promise<boolean>((resolve) => {
            resolveSecond = resolve;
          });
        }
        return true;
      },
    });

    const pStalled = watchdogRunner.run(false);
    // Still within watchdog window -> scheduled call skipped
    nowMs = 1_100;
    assert.equal(await watchdogRunner.run(false), false);
    assert.equal(watchdogCalls, 1);

    // Advance clock past watchdog window -> stale lease auto-expires and call #2 starts
    nowMs = 1_250;
    const pSecond = watchdogRunner.run(false);
    assert.equal(watchdogCalls, 2);

    // Stalled call #1 finally settles late -> must NOT release call #2's lease
    resolveStalled(false);
    await pStalled;

    nowMs = 1_300;
    assert.equal(
      await watchdogRunner.run(false),
      false,
      'late completion of expired capture must not release the active lease',
    );
    assert.equal(watchdogCalls, 2);

    // Call #2 finishes -> lease is released and call #3 succeeds
    resolveSecond(true);
    assert.equal(await pSecond, true);
    assert.equal(await watchdogRunner.run(false), true);
    assert.equal(watchdogCalls, 3);
  });

  it('captureCompactStageJpeg times out hung Page.captureScreenshot, falls back to Shadow, resumes 1 FPS frames, and preserves privacy fence', async () => {
    const tmpDir = makeTempDir('vision-recovery');

    const upstreamVideoFrames: Array<Record<string, unknown>> = [];
    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_vis_1' }));
        } else if (msg.event_type === 'input.video.append') {
          upstreamVideoFrames.push(msg);
        }
      });
    });

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir: join(tmpDir, 'data'),
      workspaceDir: join(tmpDir, 'workspace'),
      initialControlState: 'AGENT_CONTROL',
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyVisionRecoveryTest00000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    let cdpScreenshotAttempts = 0;
    let shadowFallbackCalls = 0;
    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;

    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter,
      stageVisionIntervalMs: 250,
      stageVisionCdpTimeoutMs: 60,
      stageVisionShadowTimeoutMs: 120,
      stageVisionSnapshotTimeoutMs: 120,
      stageVisionLeaseTimeoutMs: 400,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        shouldPreferForDesktopScreenshot: () => true,
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          { targetId: 't_hung_shot', type: 'page', title: 'Hung Tab', url: 'https://example.com/' },
        ],
        cdpCommand: async <T = unknown>(method: string): Promise<CdpCommandResult<T>> => {
          if (method === 'Page.captureScreenshot') {
            cdpScreenshotAttempts += 1;
            // Never resolves — must time out cleanly and fall back without locking stage vision
            return new Promise<CdpCommandResult<T>>(() => {});
          }
          return { ok: true, result: {} as T };
        },
      },
      getShadow: () =>
        ({
          windows: () => [{ id: 'w1', hidden: false, minimized: false, width: 1280, height: 800 }],
          screenshotEncoded: async () => {
            shadowFallbackCalls += 1;
            const frame = Buffer.alloc(64, (shadowFallbackCalls * 37) & 0xff);
            frame[0] = 0xff;
            frame[1] = 0xd8;
            frame[2] = 0xff;
            frame[3] = 0xe0;
            frame[frame.length - 2] = 0xff;
            frame[frame.length - 1] = 0xd9;
            return {
              data: frame,
              mimeType: 'image/jpeg',
              width: 640,
              height: 400,
            };
          },
        }) as never,
    });

    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      clientWs.on('message', (raw) => {
        const m = JSON.parse(String(raw)) as { type?: string; error?: string };
        if (m.type === 'live.ready') resolveReady();
        if (m.type === 'live.error') rejectReady(new Error(m.error));
      });
      clientWs.once('error', rejectReady);
    });

    // Wait for at least 2 frames to arrive: initial forced frame + at least one subsequent scheduled interval frame
    await waitForCondition(
      () => upstreamVideoFrames.length >= 2,
      2_500,
      'at least 2 fallback video frames after hung Page.captureScreenshot',
    );
    assert.ok(cdpScreenshotAttempts >= 2, 'expected hung CDP screenshot to be timed out and retried on next tick');
    assert.ok(shadowFallbackCalls >= 2, 'expected Shadow fallback to supply frames after CDP timeout');

    // Privacy fence check: locking AWAITING_HUMAN must stop all further captures and video sends
    arbiter.requestHumanTakeover({ windowId: 'w1', kind: 'login', reason: 'privacy test' });
    await new Promise((r) => setTimeout(r, 150));
    const framesWhileLockedBefore = upstreamVideoFrames.length;
    const shadowCallsBefore = shadowFallbackCalls;
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(
      upstreamVideoFrames.length,
      framesWhileLockedBefore,
      'privacy fence must block sending video frames while locked',
    );
    assert.equal(
      shadowFallbackCalls,
      shadowCallsBefore,
      'privacy fence must block capturing stage frames while locked',
    );

    clientWs.close();
  });
});
