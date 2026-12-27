import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import { createLiveReflexActuators } from '../src/managed-live-reflex.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';
import {
  AppleContainerVmDriver,
  type CdpCallOptions,
  type CdpCommandResult,
  type CdpTarget,
} from '../src/vm-driver.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-cdp-timeout-${prefix}-`));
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

describe('live bridge per-call CDP timeouts', () => {
  it('HostBrowserManager.cdpTargets and cdpCommand enforce per-call timeoutMs, clear pending entries, and fall back to snapshotTabs()', async () => {
    const root = makeTempDir('hb-timeout');
    const profileDir = join(root, 'profile');
    const downloadsDir = join(root, 'downloads');
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(downloadsDir, { recursive: true });

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    const cdpPort = (wss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    let stallTargets = false;
    let stallEval = false;
    let targetCounter = 0;

    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === 'Target.getTargets') {
          if (stallTargets) {
            return; // Simulate hung CDP socket
          }
          const infos = [];
          for (let i = 1; i <= Math.max(1, targetCounter); i += 1) {
            infos.push({
              targetId: `T${i}`,
              type: 'page',
              title: `Cached Tab ${i}`,
              url: 'https://example.com/',
            });
          }
          ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: infos } }));
          return;
        }
        if (msg.method === 'Runtime.evaluate' && stallEval) {
          return; // Simulate frozen tab renderer
        }
        if (msg.method === 'Target.createTarget') {
          targetCounter += 1;
          const tid = `T${targetCounter}`;
          const sid = `S${targetCounter}`;
          ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
          ws.send(
            JSON.stringify({
              method: 'Target.attachedToTarget',
              params: {
                sessionId: sid,
                targetInfo: {
                  targetId: tid,
                  type: 'page',
                  title: 'Cached Example Page',
                  url: String(msg.params?.url ?? 'https://example.com/'),
                },
                waitingForDebugger: false,
              },
            }),
          );
          return;
        }
        if (msg.method === 'Target.attachToTarget') {
          const tid = String(msg.params?.targetId ?? 'T1');
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `S-${tid}` } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    let fakeAlive = false;
    const mgr = new HostBrowserManager({
      profileDir,
      downloadsDir,
      spaceDir: join(root, 'space'),
      egressBrowserPort: 19999,
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      launchImpl: async (opts) => {
        targetCounter = 0;
        fakeAlive = true;
        const exitCbs = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
        return {
          binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
          pid: 22222,
          wsUrl: `ws://127.0.0.1:${cdpPort}`,
          debugPort: cdpPort,
          profileDir: opts.profileDir,
          process: {} as unknown as import('node:child_process').ChildProcess,
          isAlive: () => fakeAlive,
          stop: async () => {
            fakeAlive = false;
            for (const cb of exitCbs) cb(0, null);
          },
          onExit: (cb) => {
            exitCbs.add(cb);
            return () => exitCbs.delete(cb);
          },
        };
      },
    });
    closers.push(() => mgr.stop());

    const created = await mgr.newTab('https://example.com/');
    assert.equal(created.ok, true);
    const tabId = created.tab?.targetId;
    assert.ok(tabId, 'expected created tab targetId');

    // 1. Hung Target.getTargets times out at 80ms, clears pending map, and falls back to snapshotTabs()
    stallTargets = true;
    const tStart = Date.now();
    const fallbackTargets = await mgr.cdpTargets({ timeoutMs: 80 });
    const tElapsed = Date.now() - tStart;

    assert.ok(
      tElapsed < 600,
      `expected cdpTargets({ timeoutMs: 80 }) to fall back quickly, took ${tElapsed}ms`,
    );
    assert.ok(
      fallbackTargets.some((t) => t.targetId === tabId && t.url.includes('example.com')),
      `expected cached snapshotTabs fallback target ${tabId}, got ${JSON.stringify(fallbackTargets)}`,
    );
    const pendingAfterTargets = (mgr as unknown as { pending: Map<number, unknown> }).pending;
    assert.equal(pendingAfterTargets.size, 0, 'pending CDP map must be cleared on cdpTargets timeout');

    // 2. Hung Runtime.evaluate times out within budget, clears pending map, and returns structured error
    stallEval = true;
    const cStart = Date.now();
    const evalRes = await mgr.cdpCommand(
      'Runtime.evaluate',
      { expression: '1+1', returnByValue: true },
      tabId,
      { timeoutMs: 150 },
    );
    const cElapsed = Date.now() - cStart;

    assert.ok(
      cElapsed < 800,
      `expected cdpCommand({ timeoutMs: 150 }) to fail fast, took ${cElapsed}ms`,
    );
    assert.equal(evalRes.ok, false);
    assert.match(evalRes.error ?? '', /timed out after (?:\d|[1-9]\d|1[0-4]\d|150)ms: Runtime\.evaluate/i);
    assert.equal(pendingAfterTargets.size, 0, 'pending CDP map must be cleared on cdpCommand timeout');
  });

  it('VmDriver.cdpTargets and cdpCommand apply per-call timeoutMs to AbortSignal.timeout and abort hung HTTP requests', async () => {
    let abortedTargetsReq = false;
    let abortedCommandReq = false;

    const launcherServer = createServer((req, res) => {
      if (req.url?.startsWith('/cdp/targets')) {
        req.on('close', () => {
          if (!res.writableEnded) abortedTargetsReq = true;
        });
        return; // Intentionally hang
      }
      if (req.url?.startsWith('/cdp/command')) {
        req.on('close', () => {
          if (!res.writableEnded) abortedCommandReq = true;
        });
        return; // Intentionally hang
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => launcherServer.listen(0, '127.0.0.1', () => resolve()));
    const launcherPort = (launcherServer.address() as AddressInfo).port;
    closers.push(async () => {
      launcherServer.closeAllConnections?.();
      await new Promise<void>((resolve) => launcherServer.close(() => resolve()));
    });

    const vm = new AppleContainerVmDriver({ launcherPort });

    const targetsStart = Date.now();
    await assert.rejects(
      () => vm.cdpTargets(undefined, { timeoutMs: 80 }),
      (err: unknown) => err instanceof Error && /timeout|abort/i.test(`${err.name} ${err.message}`),
    );
    const targetsElapsed = Date.now() - targetsStart;
    assert.ok(
      targetsElapsed < 600,
      `expected VmDriver.cdpTargets to abort near 80ms, took ${targetsElapsed}ms`,
    );

    const cmdStart = Date.now();
    await assert.rejects(
      () => vm.cdpCommand('Page.reload', {}, 't1', undefined, { timeoutMs: 80 }),
      (err: unknown) => err instanceof Error && /timeout|abort/i.test(`${err.name} ${err.message}`),
    );
    const cmdElapsed = Date.now() - cmdStart;
    assert.ok(
      cmdElapsed < 600,
      `expected VmDriver.cdpCommand to abort near 80ms, took ${cmdElapsed}ms`,
    );

    await waitForCondition(
      () => abortedTargetsReq && abortedCommandReq,
      1_000,
      'launcher HTTP requests aborted on client timeout',
    );
    assert.equal(abortedTargetsReq, true);
    assert.equal(abortedCommandReq, true);
  });

  it('managed-live-ws voice handshake completes within budget when hostBrowser.cdpTargets hangs and passes short timeoutMs', async () => {
    const tmpDir = makeTempDir('ws-handshake');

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
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_fast_1' }));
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
      apiKey: 'AIzaSyHandshakeTimeoutTest00000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const observedTimeouts: Array<number | undefined> = [];
    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;

    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
      stageExtrasCdpTimeoutMs: 75,
      stageVisionIntervalMs: 60_000,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        launchApp: async () => ({ ok: true }),
        cdpTargets: (options?: CdpCallOptions) => {
          observedTimeouts.push(options?.timeoutMs);
          return new Promise<CdpTarget[]>(() => {}); // Never resolves
        },
        cdpCommand: async <T = unknown>(): Promise<CdpCommandResult<T>> => ({
          ok: true,
          result: {} as T,
        }),
      },
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      if (!liveCtrl.handleUpgrade(req, socket, head, url)) {
        socket.destroy();
      }
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const clientMessages: Array<Record<string, unknown>> = [];
    const startedAt = Date.now();
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`);
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close();
      }
    });
    clientWs.on('message', (data) => {
      clientMessages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => clientMessages.some((m) => m.type === 'live.ready'),
      2_000,
      'live.ready despite hung hostBrowser.cdpTargets',
    );
    const elapsedMs = Date.now() - startedAt;

    assert.ok(
      elapsedMs < 1_500,
      `expected live handshake to finish well below 3,800ms, took ${elapsedMs}ms`,
    );
    assert.ok(
      observedTimeouts.includes(75),
      `expected cdpTargets to receive { timeoutMs: 75 }, got ${JSON.stringify(observedTimeouts)}`,
    );
  });

  it('managed-live-ws stage hydration skips a frozen tab and collects healthy tab summaries without stalling Promise.all', async () => {
    const tmpDir = makeTempDir('ws-hydration');

    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    let upstreamSocket: WebSocket | null = null;
    upstreamWss.on('connection', (ws) => {
      upstreamSocket = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_hyd_1' }));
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
      apiKey: 'AIzaSyHydrationTimeoutTest0000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const evalTimeouts: Array<{ targetId?: string; timeoutMs?: number }> = [];
    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;

    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
      stageExtrasCdpTimeoutMs: 100,
      stageHydrationTargetsTimeoutMs: 100,
      stageHydrationEvalTimeoutMs: 80,
      stageVisionIntervalMs: 60_000,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          {
            targetId: 'tab_frozen',
            type: 'page',
            title: 'Frozen Tab',
            url: 'https://frozen.example.com/report',
          },
          {
            targetId: 'tab_healthy',
            type: 'page',
            title: 'Healthy Markets',
            url: 'https://healthy.example.com/markets',
          },
        ],
        cdpCommand: async <T = unknown>(
          method: string,
          _params?: Record<string, unknown>,
          targetId?: string,
          options?: CdpCallOptions,
        ): Promise<CdpCommandResult<T>> => {
          if (method === 'Runtime.evaluate') {
            evalTimeouts.push({ targetId, timeoutMs: options?.timeoutMs });
            if (targetId === 'tab_frozen') {
              return new Promise<CdpCommandResult<T>>(() => {}); // Hung tab
            }
            if (targetId === 'tab_healthy') {
              return {
                ok: true,
                targetId,
                result: {
                  result: {
                    value: {
                      readyState: 'complete',
                      url: 'https://healthy.example.com/markets',
                      title: 'Healthy Markets Live',
                      headings: ['Market Summary'],
                      topItems: ['Index up 1.2%'],
                      textPreview: 'Healthy Markets Live summary text',
                    },
                  },
                } as T,
              };
            }
          }
          return { ok: true, result: {} as T };
        },
      },
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      if (!liveCtrl.handleUpgrade(req, socket, head, url)) {
        socket.destroy();
      }
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const clientMessages: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`);
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close();
      }
    });
    clientWs.on('message', (data) => {
      clientMessages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => clientMessages.some((m) => m.type === 'live.ready') && upstreamSocket !== null,
      2_000,
      'live.ready',
    );

    const synthStart = Date.now();
    upstreamSocket!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_synth_1',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Build a live briefing dashboard from open tabs',
          kind: 'dashboard',
          title: 'Live Briefing',
        },
      }),
    );

    await waitForCondition(
      () => clientMessages.some((m) => m.type === 'live.sources'),
      2_000,
      'live.sources emitted after skipping frozen tab',
    );
    const synthHydrationMs = Date.now() - synthStart;

    assert.ok(
      synthHydrationMs < 1_500,
      `expected hydration to skip frozen tab quickly, took ${synthHydrationMs}ms`,
    );
    const sourcesEvent = clientMessages.find((m) => m.type === 'live.sources') as
      | { sources?: Array<{ url: string; label: string }> }
      | undefined;
    assert.ok(
      sourcesEvent?.sources?.some((s) => s.url.includes('healthy.example.com')),
      `expected healthy tab in live.sources, got ${JSON.stringify(sourcesEvent)}`,
    );
    assert.ok(
      !sourcesEvent?.sources?.some((s) => s.url.includes('frozen.example.com')),
      `expected frozen tab to be skipped from live.sources, got ${JSON.stringify(sourcesEvent)}`,
    );
    assert.ok(
      evalTimeouts.some((e) => e.targetId === 'tab_frozen' && e.timeoutMs === 80),
      `expected tab_frozen Runtime.evaluate to receive { timeoutMs: 80 }, got ${JSON.stringify(evalTimeouts)}`,
    );
  });

  it('managed-live-reflex enforces explicit short timeouts on all non-eval CDP calls and returns structured timeout errors', async () => {
    const observedCalls: Array<{ method: string; timeoutMs?: number }> = [];

    // 1. Hung cdpTargets in openUrlOrApp, browserAction, and desktopInput
    const reflexHungTargets = createLiveReflexActuators({
      cdpEvalTimeoutMs: 50,
      cdpCommandTimeoutMs: 60,
      cdpTargetsTimeoutMs: 50,
      postActionSettleMs: 0,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        launchApp: async () => ({ ok: true }),
        cdpTargets: (options?: CdpCallOptions) => {
          observedCalls.push({ method: 'cdpTargets', timeoutMs: options?.timeoutMs });
          return new Promise<CdpTarget[]>(() => {});
        },
        cdpCommand: async <T = unknown>(): Promise<CdpCommandResult<T>> => ({
          ok: true,
          result: {} as T,
        }),
      },
    });

    const t1 = Date.now();
    const openTargetsTimeout = await reflexHungTargets.openUrlOrApp({
      sessionId: 's1',
      url: 'https://example.com',
    });
    assert.equal(openTargetsTimeout.ok, false);
    assert.match(String(openTargetsTimeout.error ?? ''), /timed out/i);
    assert.ok(Date.now() - t1 < 500);

    const browserTargetsTimeout = await reflexHungTargets.browserAction({
      sessionId: 's1',
      action: 'reload',
    });
    assert.equal(browserTargetsTimeout.ok, false);
    assert.match(String(browserTargetsTimeout.error ?? ''), /timed out/i);

    const desktopTargetsTimeout = await reflexHungTargets.desktopInput({
      sessionId: 's1',
      action: 'type',
      text: 'hello',
    });
    assert.equal(desktopTargetsTimeout.ok, false);
    assert.match(String(desktopTargetsTimeout.error ?? ''), /timed out/i);

    // 2. Hung Target.createTarget (VM backend), Page.reload, Page.getNavigationHistory, Page.navigateToHistoryEntry
    let hangHistoryNav = false;
    const reflexVm = createLiveReflexActuators({
      cdpEvalTimeoutMs: 50,
      cdpCommandTimeoutMs: 60,
      cdpTargetsTimeoutMs: 50,
      postActionSettleMs: 0,
      vm: {
        launchApp: async () => ({ ok: true }),
        cdpTargets: async (_port?: number, options?: CdpCallOptions) => {
          observedCalls.push({ method: 'vm.cdpTargets', timeoutMs: options?.timeoutMs });
          return [{ targetId: 't_main', type: 'page', title: 'Main', url: 'https://a.example.com/' }];
        },
        cdpCommand: async <T = unknown>(
          method: string,
          _params?: Record<string, unknown>,
          _targetId?: string,
          _cdpPort?: number,
          options?: CdpCallOptions,
        ): Promise<CdpCommandResult<T>> => {
          observedCalls.push({ method, timeoutMs: options?.timeoutMs });
          if (method === 'Target.createTarget' || method === 'Page.reload') {
            return new Promise<CdpCommandResult<T>>(() => {});
          }
          if (method === 'Page.getNavigationHistory') {
            if (!hangHistoryNav) {
              return new Promise<CdpCommandResult<T>>(() => {});
            }
            return {
              ok: true,
              result: {
                currentIndex: 1,
                entries: [
                  { id: 1, url: 'https://prev.example.com/', title: 'Prev' },
                  { id: 2, url: 'https://a.example.com/', title: 'Main' },
                ],
              } as T,
            };
          }
          if (method === 'Page.navigateToHistoryEntry') {
            return new Promise<CdpCommandResult<T>>(() => {});
          }
          return { ok: true, result: {} as T };
        },
      },
    });

    const createTimeout = await reflexVm.openUrlOrApp({
      sessionId: 's1',
      url: 'https://b.example.com/',
    });
    assert.equal(createTimeout.ok, false);
    assert.match(String(createTimeout.error ?? ''), /timed out.*Target\.createTarget/i);

    const reloadTimeout = await reflexVm.browserAction({
      sessionId: 's1',
      action: 'reload',
    });
    assert.equal(reloadTimeout.ok, false);
    assert.match(String(reloadTimeout.error ?? ''), /timed out.*Page\.reload/i);

    const histTimeout = await reflexVm.browserAction({
      sessionId: 's1',
      action: 'back',
    });
    assert.equal(histTimeout.ok, false);
    assert.match(String(histTimeout.error ?? ''), /timed out.*Page\.getNavigationHistory/i);

    hangHistoryNav = true;
    const navHistTimeout = await reflexVm.browserAction({
      sessionId: 's1',
      action: 'back',
    });
    assert.equal(navHistTimeout.ok, false);
    assert.match(String(navHistTimeout.error ?? ''), /timed out.*Page\.navigateToHistoryEntry/i);

    // 3. Hung Input.dispatchMouseEvent, Input.insertText, Input.dispatchKeyEvent on hostBrowser desktopInput
    const reflexHostInput = createLiveReflexActuators({
      cdpEvalTimeoutMs: 50,
      cdpCommandTimeoutMs: 60,
      cdpTargetsTimeoutMs: 50,
      postActionSettleMs: 0,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          { targetId: 't_hb', type: 'page', title: 'App', url: 'https://app.example.com/' },
        ],
        cdpCommand: async <T = unknown>(
          method: string,
          _params?: Record<string, unknown>,
          _targetId?: string,
          options?: CdpCallOptions,
        ): Promise<CdpCommandResult<T>> => {
          observedCalls.push({ method, timeoutMs: options?.timeoutMs });
          if (
            method === 'Input.dispatchMouseEvent' ||
            method === 'Input.insertText' ||
            method === 'Input.dispatchKeyEvent'
          ) {
            return new Promise<CdpCommandResult<T>>(() => {});
          }
          if (method === 'Runtime.evaluate') {
            return { ok: true, result: { result: { value: null } } as T };
          }
          return { ok: true, result: {} as T };
        },
      },
    });

    const clickTimeout = await reflexHostInput.desktopInput({
      sessionId: 's1',
      action: 'click',
      x: 100,
      y: 200,
    });
    assert.equal(clickTimeout.ok, false);
    assert.match(String(clickTimeout.error ?? ''), /timed out.*Input\.dispatchMouseEvent/i);

    const typeTimeout = await reflexHostInput.desktopInput({
      sessionId: 's1',
      action: 'type',
      text: 'hello world',
    });
    assert.equal(typeTimeout.ok, false);
    assert.match(String(typeTimeout.error ?? ''), /timed out.*Input\.insertText/i);

    const keyTimeout = await reflexHostInput.desktopInput({
      sessionId: 's1',
      action: 'key',
      key: 'Enter',
    });
    assert.equal(keyTimeout.ok, false);
    assert.match(String(keyTimeout.error ?? ''), /timed out.*Input\.dispatchKeyEvent/i);

    // Verify per-call timeoutMs was propagated into driver calls
    for (const expectedMethod of [
      'cdpTargets',
      'Target.createTarget',
      'Page.reload',
      'Page.getNavigationHistory',
      'Page.navigateToHistoryEntry',
      'Input.dispatchMouseEvent',
      'Input.insertText',
      'Input.dispatchKeyEvent',
    ]) {
      assert.ok(
        observedCalls.some((c) => c.method === expectedMethod && typeof c.timeoutMs === 'number'),
        `expected ${expectedMethod} to receive explicit timeoutMs, calls=${JSON.stringify(observedCalls)}`,
      );
    }
  });
});
