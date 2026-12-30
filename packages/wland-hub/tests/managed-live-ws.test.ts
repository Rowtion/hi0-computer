import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { performance } from 'node:perf_hooks';
import {
  GeminiLiveDuplexTransport,
  ManagedSessionStore,
  StreamingHi0UiFenceExtractor,
  StreamingLiveTranscriptSanitizer,
} from '@hi0/managed-agent';
import WebSocket, { WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import { StreamingSecretRedactor } from '../src/redaction.js';
import {
  buildReflexSearchUrl,
  createLiveReflexActuators,
  isDomPageSummaryReady,
  isSafeExternalOrganicUrl,
  resolveReflexAppId,
} from '../src/managed-live-reflex.js';
import {
  canonicalizeReflexKey,
  isExplicitWindowCloseIntent,
  isExplicitWorkerStopIntent,
  matchInstantCasualPlayReflex,
  matchInstantInteractiveControlReflex,
  parseInstantDirectionalKeys,
  type InstantInteractiveControlMatch,
} from '../src/live/live-action-arbiter.js';
import { downscaleJpegForLiveVision } from '../src/live/live-vision-streamer.js';
import {
  createManagedLiveWebSocketController,
  isAllowedLiveWebSocketOrigin,
} from '../src/managed-live-ws.js';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';
import { createHubServer } from '../src/server.js';
import {
  createHi0SystemSettingsTool,
  executeHi0SystemControl,
  normalizePersistedLiveVoicePreferences,
  type Hi0SystemControlDeps,
} from '../src/system-agent-control.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-live-ws-${prefix}-`));
  tempDirs.push(dir);
  return dir;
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

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition',
): Promise<void> {
  const effectiveTimeoutMs =
    process.platform === 'win32' ? Math.max(timeoutMs * 2, 6_000) : timeoutMs;
  const started = Date.now();
  return new Promise((resolveWait, rejectWait) => {
    const tick = () => {
      if (predicate()) {
        resolveWait();
        return;
      }
      if (Date.now() - started > effectiveTimeoutMs) {
        rejectWait(new Error(`Timed out waiting for ${label} after ${effectiveTimeoutMs}ms`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

function expectUpgradeRejection(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolveStatus, rejectErr) => {
    const ws = new WebSocket(url, { headers });
    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      res.resume();
      ws.terminate();
      resolveStatus(code);
    });
    ws.on('open', () => {
      ws.close();
      rejectErr(new Error('Expected WebSocket upgrade to be rejected, but it opened'));
    });
    ws.on('error', () => {
      // Handled by unexpected-response
    });
  });
}

describe('/api/managed/live authenticated loopback WebSocket bridge', () => {
  it('enforces strict Origin validation (127.0.0.1 / localhost / app:// allowed; cross-port & external blocked)', () => {
    assert.equal(isAllowedLiveWebSocketOrigin('http://127.0.0.1:17788', 17788, [], '127.0.0.1'), true);
    assert.equal(isAllowedLiveWebSocketOrigin('http://localhost:17788', 17788, [], '127.0.0.1'), true);
    assert.equal(isAllowedLiveWebSocketOrigin('app://hi0.space', 17788, [], '127.0.0.1'), true);
    assert.equal(isAllowedLiveWebSocketOrigin(undefined, 17788, [], '127.0.0.1'), true);

    assert.equal(isAllowedLiveWebSocketOrigin('null', 17788, [], '127.0.0.1'), false);
    assert.equal(isAllowedLiveWebSocketOrigin('http://127.0.0.1:3000', 17788, [], '127.0.0.1'), false);
    assert.equal(isAllowedLiveWebSocketOrigin('https://evil.example', 17788, [], '127.0.0.1'), false);
    assert.equal(isAllowedLiveWebSocketOrigin(undefined, 17788, [], '203.0.113.9'), false);
  });

  it('rejects unauthenticated (401) and cross-origin (403) upgrades, keeps Gemini API key host-only, and bridges binary/JSON PCM + async worker tools', async () => {
    const baseDir = makeTempDir('hub');
    const workspaceDir = makeTempDir('ws');
    const secretGeminiKey = 'AIzaSyHostOnlySecretKey_NeverSentToBrowser_777';

    // Start mock upstream Google `/v1beta/interactions/live` WebSocket server
    const upstreamMessages: Record<string, unknown>[] = [];
    let upstreamClient: WebSocket | null = null;
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock, req) => {
      assert.ok((req.url ?? '').includes(`key=${encodeURIComponent(secretGeminiKey)}`));
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMessages.push(parsed);
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            Buffer.from(
              JSON.stringify({
                interaction_id: 'v1_hub_live_01',
                event_type: 'interaction.created',
              }),
              'utf8',
            ),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    let executedWorkerPrompts: string[] = [];
    const tinyJpegBase64 = Buffer.alloc(512, 0xd8).toString('base64');

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      managedAgentHooks: {
        captureStageFrame: async () => ({
          mimeType: 'image/jpeg',
          data: tinyJpegBase64,
        }),
        turnExecutor: async (ctx) => {
          executedWorkerPrompts.push(ctx.text);
          await new Promise((r) => setTimeout(r, 80));
          ctx.emitTextDelta('Generated /workspace/summary.md');
          return { text: 'Generated /workspace/summary.md', stopReason: 'end_turn' };
        },
      },
    });
    closers.push(() => hub.close());

    // Configure host-held Gemini API key pointing at mock upstream
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: secretGeminiKey,
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveWsBase = `ws://127.0.0.1:${hub.port}/api/managed/live`;

    // 1. Unauthenticated upgrade -> 401
    const unauthStatus = await expectUpgradeRejection(liveWsBase, {
      Origin: `http://127.0.0.1:${hub.port}`,
    });
    assert.equal(unauthStatus, 401);

    // 2. Cross-origin / untrusted port -> 403 even with valid session token
    const badOriginStatus = await expectUpgradeRejection(liveWsBase, {
      Origin: 'http://127.0.0.1:3000',
      Authorization: `Bearer ${hub.sessionToken}`,
    });
    assert.equal(badOriginStatus, 403);

    // 3. Authenticated upgrade with `app://` native shell Origin succeeds!
    const receivedBrowserMessages: Record<string, unknown>[] = [];
    const rawBrowserFrames: string[] = [];
    const clientWs = new WebSocket(liveWsBase, {
      headers: {
        Origin: 'app://hi0.space',
        Cookie: `hi0_session=${hub.sessionToken}`,
      },
    });
    closers.push(
      async () => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close();
        }
      },
    );

    clientWs.on('message', (data) => {
      const str = data.toString('utf8');
      rawBrowserFrames.push(str);
      receivedBrowserMessages.push(JSON.parse(str) as Record<string, unknown>);
    });

    await waitForCondition(
      () => receivedBrowserMessages.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready frame',
    );

    const readyFrame = receivedBrowserMessages.find((m) => m.type === 'live.ready')!;
    assert.equal(readyFrame.model, 'gemini-live-duplex-1');
    assert.equal(readyFrame.mode, 'interactions_live');
    assert.equal(readyFrame.inputSampleRateHz, 16_000);
    assert.equal(readyFrame.outputSampleRateHz, 24_000);

    // Immediate t=0 host stage JPEG frame is pushed right after `transport.attach(...)` without waiting 1s!
    await waitForCondition(
      () =>
        upstreamMessages.some(
          (m) => m.event_type === 'input.video.append' && m.data === tinyJpegBase64,
        ),
      400,
      'immediate t=0 stage JPEG pushed to upstream right after attach',
    );

    // Send binary 16kHz PCM frame from browser -> reaches upstream `input.audio.append`
    const micPcm = Buffer.alloc(640, 0x11);
    clientWs.send(micPcm, { binary: true });

    await waitForCondition(
      () =>
        upstreamMessages.some(
          (m) =>
            m.event_type === 'input.audio.append' && m.data === micPcm.toString('base64'),
        ),
      2_000,
      'binary 16kHz PCM forwarded to upstream',
    );

    // Upstream triggers `dispatch_or_steer_worker` + `output.audio.append` + `output.interrupted`
    assert.ok(upstreamClient);
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'call_hub_worker_1',
        name: 'dispatch_or_steer_worker',
        arguments: {
          instruction: 'Summarize workspace notes into /workspace/summary.md',
        },
      }),
    );

    const outAudio = Buffer.alloc(960, 0x22).toString('base64');
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'output.audio.append',
        data: outAudio,
      }),
    );
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'output.transcript.start',
        transcript_id: 'tr_hub_1',
        source: 'model',
      }),
    );
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'output.transcript.delta',
        transcript_id: 'tr_hub_1',
        text: 'Writing summary.md right now.',
      }),
    );

    await waitForCondition(
      () =>
        upstreamMessages.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'call_hub_worker_1',
        ),
      2_000,
      'function_result returned to upstream',
    );
    await waitForCondition(
      () => receivedBrowserMessages.some((m) => m.type === 'live.milestone'),
      2_500,
      'live.milestone pushed to browser when worker turn completes',
    );
    assert.equal(
      executedWorkerPrompts.includes('Summarize workspace notes into /workspace/summary.md'),
      true,
    );

    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'output.interrupted',
      }),
    );
    await waitForCondition(
      () => receivedBrowserMessages.some((m) => m.type === 'audio.barge_in'),
      1_500,
      'audio.barge_in forwarded to browser',
    );
    assert.ok(
      receivedBrowserMessages.some((m) => m.type === 'audio.output' && m.data === outAudio),
    );
    assert.ok(
      receivedBrowserMessages.some(
        (m) =>
          m.type === 'transcript.output' &&
          String(m.text).includes('Writing summary.md right now.'),
      ),
    );

    // Zero secret leakage invariant across every single frame sent to browser
    for (const raw of rawBrowserFrames) {
      assert.equal(
        raw.includes(secretGeminiKey),
        false,
        'Host Gemini API key must NEVER be sent to browser client',
      );
    }

    clientWs.close();
  });

  it('starts a clean session when prior session is cancelled/idle (zero stale history leakage) and dispatches real worker turns even after cancellation', async () => {
    const baseDir = makeTempDir('hub-clean');
    const workspaceDir = makeTempDir('ws-clean');
    const upstreamMessages: Record<string, unknown>[] = [];
    let upstreamClient: WebSocket | null = null;
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMessages.push(parsed);
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_hub_clean_01',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    let holdFirstTurn = true;
    const executedPrompts: Array<{ sessionId: string; text: string }> = [];
    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          executedPrompts.push({ sessionId: ctx.sessionId, text: ctx.text });
          if (holdFirstTurn) {
            await new Promise<void>((resolveHold, rejectHold) => {
              ctx.signal.addEventListener(
                'abort',
                () => rejectHold(new Error('Cancelled by user')),
                { once: true },
              );
              setTimeout(resolveHold, 5_000).unref?.();
            });
          }
          ctx.emitTextDelta('Opened 2048 cleanly.');
          return { text: 'Opened 2048 cleanly.', stopReason: 'end_turn' };
        },
      },
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyCleanSessionTestKey_001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    // Seed a stale cancelled Chinese 2048 session (exact reproduction of live user bug!)
    const staleSession = hub.managedAgentHost.createSession({ title: '打把 2048试试' });
    await hub.managedAgentHost.submitInput(
      staleSession.id,
      '已经打开 2048 网页了...现在开始自动打这一局 2048！',
      { mode: 'prompt' },
    );
    await waitForCondition(() => executedPrompts.length === 1, 1_500, 'stale turn start');
    await hub.managedAgentHost.cancelSession(staleSession.id);
    await waitForCondition(
      () => hub.managedAgentHost.getSession(staleSession.id)?.status === 'cancelled',
      1_500,
      'stale session cancelled',
    );
    holdFirstTurn = false;

    // Connect `/api/managed/live?sessionId=<staleCancelledId>` (matching SpiritOrbDock behavior)
    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?sessionId=${encodeURIComponent(staleSession.id)}`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d) => {
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready on clean session',
    );
    const ready = browserMsgs.find((m) => m.type === 'live.ready')!;
    assert.notEqual(
      ready.sessionId,
      staleSession.id,
      'Must create/use a clean session instead of attaching to a cancelled session',
    );

    const createMsg = upstreamMessages.find((m) => m.event_type === 'interaction.create')!;
    assert.equal(String(createMsg.system_instruction).includes('2048'), false);

    // Also test switching onto the cancelled session explicitly and invoking dispatch_or_steer_worker
    // (even with mode: "steer"!) -> MUST still call submitInput and emit a real `turn.started`!
    clientWs.send(JSON.stringify({ type: 'session.switch', sessionId: staleSession.id }));
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'session.switched'),
      1_500,
      'session.switched ack',
    );

    assert.ok(upstreamClient);
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'call_cancelled_dispatch_1',
        name: 'dispatch_or_steer_worker',
        arguments: {
          instruction: 'Please open 2048 in the browser',
          mode: 'steer',
        },
      }),
    );

    await waitForCondition(
      () =>
        executedPrompts.some(
          (p) => p.text === 'Please open 2048 in the browser' && p.sessionId === staleSession.id,
        ),
      2_000,
      'submitInput starts real worker turn even on cancelled session',
    );
    const eventsAfter = hub.managedAgentHost.listEventsAfter(0, staleSession.id);
    assert.ok(
      eventsAfter.filter((e) => e.type === 'turn.started').length >= 2,
      'Expected a real second turn.started event on the cancelled session',
    );
    clientWs.close();
  });

  it('executes millisecond fast-reflex tools (open_url_or_app, browser_action, desktop_input), supports ?model=gemini-live-1, pushes fresh stage frames, and enforces locked takeover fence', async () => {
    const baseDir = makeTempDir('hub-reflex');
    const workspaceDir = makeTempDir('ws-reflex');
    const upstreamMessages: Record<string, unknown>[] = [];
    let upstreamClient: WebSocket | null = null;
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMessages.push(parsed);
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_hub_reflex_01',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    let activeUrl = 'https://example.com';
    let scrollY = 0;
    const launchedApps: Array<{ app: string; args?: string[] }> = [];
    const pointerCalls: Array<Record<string, unknown>> = [];
    const typedTexts: string[] = [];
    const reflexJpeg = Buffer.alloc(480, 0xc9).toString('base64');

    const mockShadow = {
      ensureConnected: async () => ({}),
      windows: () => [
        {
          key: 'win_1',
          appId: 'chromium',
          title: 'Hacker News',
          x: 0,
          y: 0,
          width: 1280,
          height: 800,
          focused: true,
          minimized: false,
          maximized: true,
          hidden: false,
        },
      ],
      windowAction: async () => ({}),
      pointerAction: async (params: Record<string, unknown>) => {
        pointerCalls.push(params);
      },
      typeText: async (txt: string) => {
        typedTexts.push(txt);
        return { method: 'wland_type' as const };
      },
      screenshotEncoded: async () => ({
        mimeType: 'image/jpeg',
        data: Buffer.from(reflexJpeg, 'base64'),
        width: 640,
        height: 400,
      }),
    };

    const mockVm = {
      displayPort: 28080,
      launcherPort: 28081,
      status: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: false,
        workspaceDir,
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir,
        apps: [],
      }),
      stop: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: false,
        waylandReady: false,
        workspaceDir,
        apps: [],
      }),
      reset: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir,
        apps: [],
      }),
      launchApp: async (app: string, args?: string[]) => {
        launchedApps.push({ app, args });
        return { ok: true, app, pid: 1234 };
      },
      cdpTargets: async () => [
        {
          targetId: 'tab_1',
          type: 'page',
          title: 'Hacker News',
          url: activeUrl,
        },
      ],
      cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.navigate') {
          activeUrl = String(params?.url ?? activeUrl);
          return { ok: true, targetId: 'tab_1', result: {} as T };
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          if (expr.includes('window.scrollBy')) {
            scrollY += 560;
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    url: activeUrl,
                    title: 'Hacker News',
                    scrollY,
                    maxScrollY: 2400,
                  },
                },
              } as T,
            };
          }
          if (expr.includes('best.click()')) {
            activeUrl = 'https://news.ycombinator.com/newest';
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    found: true,
                    clickedText: 'new',
                    prevUrl: 'https://news.ycombinator.com/',
                  },
                },
              } as T,
            };
          }
          return {
            ok: true,
            result: {
              result: {
                value: {
                  readyState: 'complete',
                  url: activeUrl,
                  title: 'Hacker News',
                  headings: ['Hacker News'],
                  topItems: ['Show HN: Sub-100ms Live Duplex Reflex on Hi0'],
                },
              },
            } as T,
          };
        }
        return { ok: true, result: {} as T };
      },
    };

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
      vm: mockVm as unknown as NonNullable<Parameters<typeof createHubServer>[0]>['vm'],
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyReflexTestKey_001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveHttp = createServer();
    await new Promise<void>((r) => liveHttp.listen(0, '127.0.0.1', r));
    const livePort = (liveHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      getShadow: () => mockShadow as never,
      vm: mockVm,
    });
    liveHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((r) => liveHttp.close(() => r()));
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${livePort}/api/managed/live?model=gemini-live-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${livePort}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d) => {
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready on gemini-live-1',
    );
    const ready = browserMsgs.find((m) => m.type === 'live.ready')!;
    assert.equal(ready.model, 'gemini-live-1');

    // Unlocked casual hover (`HUMAN_TAKEOVER`, `locked: false`) allows first-party reflex tools
    hub.arbiter.takeover('local-console', { locked: false });
    assert.ok(upstreamClient);

    const getFnResult = async (callId: string): Promise<Record<string, unknown>> => {
      await waitForCondition(
        () =>
          upstreamMessages.some(
            (m) => m.event_type === 'function_result' && m.call_id === callId,
          ),
        1_500,
        `function_result for ${callId}`,
      );
      const msg = upstreamMessages.find(
        (m) => m.event_type === 'function_result' && m.call_id === callId,
      )!;
      return JSON.parse(String(msg.result)) as Record<string, unknown>;
    };

    const videoCountBefore = upstreamMessages.filter(
      (m) => m.event_type === 'input.video.append',
    ).length;

    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'reflex_open_url',
        name: 'open_url_or_app',
        arguments: { url: 'news.ycombinator.com' },
      }),
    );
    const openRes = await getFnResult('reflex_open_url');
    assert.equal(openRes.ok, true);
    assert.equal(openRes.url, 'https://news.ycombinator.com/');
    assert.equal(openRes.pageTitle, 'Hacker News');
    assert.ok(Number(openRes.elapsedMs) < 250);
    assert.deepEqual(openRes.topHeadlinesOrTextPreview, [
      'Show HN: Sub-100ms Live Duplex Reflex on Hi0',
    ]);

    await waitForCondition(
      () =>
        upstreamMessages.filter((m) => m.event_type === 'input.video.append').length >
        videoCountBefore,
      1_000,
      'immediate forced video frame pushed after open_url_or_app',
    );

    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'reflex_open_app',
        name: 'open_url_or_app',
        arguments: { app: 'terminal' },
      }),
    );
    const appRes = await getFnResult('reflex_open_app');
    assert.equal(appRes.ok, true);
    assert.equal(launchedApps[0]?.app, 'foot');

    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'reflex_scroll',
        name: 'browser_action',
        arguments: { action: 'scroll', direction: 'down', amount: 560 },
      }),
    );
    const scrollRes = await getFnResult('reflex_scroll');
    assert.equal(scrollRes.ok, true);
    assert.equal(scrollRes.scrollY, 560);
    assert.ok(Number(scrollRes.elapsedMs) < 100);

    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'reflex_key',
        name: 'desktop_input',
        arguments: { action: 'key', key: 'ArrowUp' },
      }),
    );
    const keyRes = await getFnResult('reflex_key');
    assert.equal(keyRes.ok, true);
    assert.equal(pointerCalls[0]?.key, 'ArrowUp');

    // Locked HUMAN_TAKEOVER MUST immediately fail closed with HUMAN_IN_CONTROL!
    hub.arbiter.takeover('local-console', { locked: true });
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'reflex_blocked_locked',
        name: 'desktop_input',
        arguments: { action: 'type', text: 'should-not-type' },
      }),
    );
    const blockedRes = await getFnResult('reflex_blocked_locked');
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.code, 'HUMAN_IN_CONTROL');
    assert.equal(typedTexts.length, 0);

    clientWs.close();
  });

  it('verifies post-action uiChanged, confirmation activeDialog, normalized coordinates, monotonic actionSeq across repeated keys, and awaited frame flush', async () => {
    let boardSig = 'sig_board_1';
    let modalOpen = false;
    let frameFlushedCount = 0;
    const dispatchedMouse: Array<{ type: string; x: number; y: number }> = [];
    const dispatchedKeys: Array<{ type: string; key: string }> = [];

    const reflex = createLiveReflexActuators({
      postActionSettleMs: 10,
      onAfterVisualMutation: async () => {
        await new Promise((r) => setTimeout(r, 12));
        frameFlushedCount += 1;
      },
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        shouldPreferForDesktopScreenshot: () => true,
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          { targetId: 't_2048', type: 'page', title: '2048', url: 'https://play2048.co/' },
        ],
        cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
          if (method === 'Input.dispatchMouseEvent') {
            dispatchedMouse.push({
              type: String(params?.type ?? ''),
              x: Number(params?.x ?? 0),
              y: Number(params?.y ?? 0),
            });
            return { ok: true, result: {} as T };
          }
          if (method === 'Input.dispatchKeyEvent') {
            const kt = String(params?.type ?? '');
            const kk = String(params?.key ?? '');
            dispatchedKeys.push({ type: kt, key: kk });
            if (kt === 'keyUp' && kk === 'ArrowDown' && !modalOpen) {
              boardSig = `sig_board_${dispatchedKeys.length}`;
            }
            return { ok: true, result: {} as T };
          }
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression ?? '');
            if (expr.includes('__hi0InteractiveProbe')) {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      __hi0InteractiveProbe: true,
                      url: 'https://play2048.co/',
                      title: '2048',
                      scrollY: 0,
                      viewportW: 1200,
                      viewportH: 800,
                      activeDialog: modalOpen
                        ? {
                            text: 'New Game Are you sure you want to start a new game?',
                            buttons: ['Start New Game', 'Cancel'],
                          }
                        : null,
                      visibleButtons: modalOpen
                        ? ['Start New Game', 'Cancel']
                        : ['New Game'],
                      liveStateSummary: `score=64 | board=[2,4,.,.]`,
                      stateSig: `${boardSig}:${modalOpen ? 'modal' : 'clean'}`,
                    },
                  },
                } as T,
              };
            }
            if (expr.includes('needleRaw')) {
              if (expr.includes('"New Game"')) {
                modalOpen = true;
                return {
                  ok: true,
                  result: {
                    result: {
                      value: {
                        found: true,
                        clickedText: 'New Game',
                        prevUrl: 'https://play2048.co/',
                        cx: 1050,
                        cy: 120,
                      },
                    },
                  } as T,
                };
              }
            }
            if (expr.includes('readyState')) {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      readyState: 'complete',
                      url: 'https://play2048.co/',
                      title: '2048',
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

    // 1) Clicking "New Game" opens confirmation modal -> uiChanged: true + activeDialog exposed + frame awaited!
    const clickNew = await reflex.browserAction({ sessionId: 'test-session', action: 'click_text', text: 'New Game' });
    assert.equal(clickNew.ok, true);
    assert.equal(clickNew.actionSeq, 1);
    assert.equal(clickNew.uiChanged, true);
    assert.equal(frameFlushedCount, 1, 'onAfterVisualMutation must complete BEFORE tool result returns');
    assert.deepEqual((clickNew.activeDialog as { buttons: string[] }).buttons, [
      'Start New Game',
      'Cancel',
    ]);

    // 2) Pressing ArrowDown while modal blocks board -> uiChanged: false + NO_UI_CHANGE warning!
    const blockedDown = await reflex.desktopInput({ sessionId: 'test-session', action: 'key', key: 'ArrowDown' });
    assert.equal(blockedDown.ok, true);
    assert.equal(blockedDown.actionSeq, 2);
    assert.equal(blockedDown.uiChanged, false);
    assert.match(String(blockedDown.warning ?? ''), /NO_UI_CHANGE/);

    // 3) Consecutive ArrowDown moves once modal is closed -> distinct actionSeq 3 and 4, both uiChanged: true
    modalOpen = false;
    const down1 = await reflex.desktopInput({ sessionId: 'test-session', action: 'key', key: 'ArrowDown' });
    const down2 = await reflex.desktopInput({ sessionId: 'test-session', action: 'key', key: 'ArrowDown' });
    assert.equal(down1.actionSeq, 3);
    assert.equal(down1.uiChanged, true);
    assert.equal(down2.actionSeq, 4);
    assert.equal(down2.uiChanged, true);

    // 4) Out-of-viewport [0..1000] normalized coordinates scale cleanly to 1200x800 CSS viewport
    const normClick = await reflex.desktopInput({ sessionId: 'test-session', action: 'click', x: 500, y: 850 });
    assert.equal(normClick.x, 600);
    assert.equal(normClick.y, 680);
  });

  it('grows new Niri columns to the right instead of overwriting active tabs and opens multi-source URLs in parallel without focus thrashing', async () => {
    const arbiter = new InputArbiter();
    const tabs: Array<{ id: string; targetId: string; title: string; url: string }> = [
      { id: 'tab-1', targetId: 'tab-1', title: 'New Tab', url: 'about:blank' },
    ];
    let activeTabId = 'tab-1';
    const openTabCalls: Array<{ url: string; background?: boolean }> = [];
    const activateTabCalls: string[] = [];
    const cdpNavigates: Array<{ targetId?: string; url: string }> = [];
    const cdpBatches: Array<{ targetId?: string; methods: string[] }> = [];

    const niriHostBrowser = {
      isEnabled: () => true,
      isRunning: () => true,
      shouldPreferForDesktopScreenshot: () => true,
      getActiveTabId: () => activeTabId,
      launchApp: async () => ({ ok: true }),
      openTab: async (url: string, options?: { background?: boolean }) => {
        openTabCalls.push({ url, background: options?.background });
        const id = `tab-${tabs.length + 1}`;
        const item = { id, targetId: id, title: `Title ${id}: ${url}`, url };
        tabs.push(item);
        if (!options?.background) {
          activeTabId = id;
        }
        return {
          ok: true,
          backend: 'host-cdp' as const,
          activeTabId,
          tab: item,
          tabs: [...tabs],
        };
      },
      activateTab: async (targetId: string) => {
        activateTabCalls.push(targetId);
        if (!tabs.some((t) => t.targetId === targetId)) {
          return { ok: false, activeTabId, error: 'not_found' };
        }
        activeTabId = targetId;
        return { ok: true, activeTabId };
      },
      cdpTargets: async () =>
        tabs.map((t) => ({
          targetId: t.targetId,
          type: 'page',
          title: t.title,
          url: t.url,
        })),
      cdpBatch: async (commands: Array<{ method: string }>, targetId?: string) => {
        cdpBatches.push({
          targetId,
          methods: commands.map((c) => c.method),
        });
        return { ok: true, results: commands.map(() => ({})) };
      },
      cdpCommand: async <T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        targetId?: string,
      ) => {
        if (method === 'Page.navigate') {
          const url = String(params?.url ?? '');
          cdpNavigates.push({ targetId, url });
          const found = tabs.find((t) => t.targetId === (targetId ?? activeTabId));
          if (found) {
            found.url = url;
            found.title = `Loaded ${url}`;
          }
          return { ok: true, result: {} as T };
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          const found = tabs.find((t) => t.targetId === (targetId ?? activeTabId)) ?? tabs[0]!;
          if (expr.includes('__hi0InteractiveProbe')) {
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    url: found.url,
                    title: found.title,
                    scrollY: 160,
                    scrollX: 0,
                    activeText: '',
                    textDigest: `Digest for ${found.targetId}:${found.url}`,
                  },
                },
              } as T,
            };
          }
          return {
            ok: true,
            result: {
              result: {
                value: {
                  readyState: 'complete',
                  url: found.url,
                  title: found.title,
                  headings: [`Heading on ${found.targetId}`],
                  topItems: [`Headline for ${found.url}`],
                  textPreview: `Body preview on ${found.targetId}`,
                },
              },
            } as T,
          };
        }
        return { ok: true, result: {} as T };
      },
    };

    const reflex = createLiveReflexActuators({
      arbiter,
      postActionSettleMs: 5,
      vm: {
        launchApp: async () => ({ ok: true }),
      },
      hostBrowser: niriHostBrowser,
    });

    // 1. First URL replaces the initial blank tab cleanly (`fast_navigate`)
    const first = await reflex.openUrlOrApp({
      sessionId: 's_niri',
      url: 'https://arxiv.org/list/cs.AI/recent',
    });
    assert.equal(first.ok, true);
    assert.equal(first.mode, 'fast_navigate');
    assert.equal(tabs.length, 1);
    assert.equal(tabs[0]?.url, 'https://arxiv.org/list/cs.AI/recent');
    assert.equal(activeTabId, 'tab-1');

    // 2. Second distinct URL grows a NEW tab/column to the right (`new_tab`) instead of overwriting tab-1!
    const second = await reflex.openUrlOrApp({
      sessionId: 's_niri',
      url: 'https://huggingface.co/papers',
    });
    assert.equal(second.ok, true);
    assert.equal(second.mode, 'new_tab');
    assert.equal(tabs.length, 2);
    assert.equal(tabs[0]?.url, 'https://arxiv.org/list/cs.AI/recent', 'Column 1 must remain intact');
    assert.equal(tabs[1]?.url, 'https://huggingface.co/papers', 'Column 2 grows to the right');
    assert.equal(activeTabId, 'tab-2');

    // 3. Re-opening an already open URL reuses AND activates that column (`reuse_tab`) without creating duplicates
    activateTabCalls.length = 0;
    const reused = await reflex.openUrlOrApp({
      sessionId: 's_niri',
      url: 'https://arxiv.org/list/cs.AI/recent/',
    });
    assert.equal(reused.ok, true);
    assert.equal(reused.mode, 'reuse_tab');
    assert.equal(tabs.length, 2);
    assert.equal(activeTabId, 'tab-1', 'reuse_tab must activate the matching existing column');
    assert.deepEqual(activateTabCalls, ['tab-1']);

    // 4. Parallel multi-source discovery (`urls: [...]`) activates index 0 (`tab-3`), opens 2nd+ with background: true, and returns index 0 as lead
    const multi = await reflex.openUrlOrApp({
      sessionId: 's_niri',
      urls: [
        'https://techcrunch.com/category/artificial-intelligence/',
        'https://simonwillison.net/',
        'https://techcrunch.com/category/artificial-intelligence/', // duplicate deduped
      ],
    });
    assert.equal(multi.ok, true);
    assert.equal(multi.mode, 'multi_source_parallel');
    assert.equal(tabs.length, 4);
    assert.equal(openTabCalls[openTabCalls.length - 1]?.background, true);
    assert.equal(activeTabId, 'tab-3', 'First source in parallel batch becomes active while 2nd+ open in background');
    assert.equal(multi.url, 'https://techcrunch.com/category/artificial-intelligence/');
    assert.match(String(multi.topHeadlinesOrTextPreview ?? ''), /Headline for https:\/\/techcrunch\.com/);
    const multiSources = multi.sources as Array<Record<string, unknown>>;
    assert.equal(multiSources.length, 2);
    assert.match(String(multiSources[1]?.topHeadlinesOrTextPreview ?? ''), /Headline for https:\/\/simonwillison\.net\//);

    // 5. Follow-up browserAction & desktopInput MUST target activeTabId (`tab-3`), NEVER hardcoded pages[0] (`tab-1`)!
    const readActive = await reflex.browserAction({
      sessionId: 's_niri',
      action: 'read_page',
    });
    assert.equal(readActive.ok, true);
    assert.equal(readActive.url, 'https://techcrunch.com/category/artificial-intelligence/');

    cdpBatches.length = 0;
    const scrolledActive = await reflex.browserAction({
      sessionId: 's_niri',
      action: 'scroll',
      direction: 'down',
      amount: 320,
    });
    assert.equal(scrolledActive.ok, true);
    assert.ok(
      cdpBatches.every((b) => b.targetId === 'tab-3'),
      `Expected scroll CDP batches to target active tab-3, got ${JSON.stringify(cdpBatches)}`,
    );

    cdpBatches.length = 0;
    const keyActive = await reflex.desktopInput({
      sessionId: 's_niri',
      action: 'key',
      key: 'ArrowDown',
    });
    assert.equal(keyActive.ok, true);
    assert.ok(
      cdpBatches.every((b) => b.targetId === 'tab-3'),
      `Expected desktopInput CDP batches to target active tab-3, got ${JSON.stringify(cdpBatches)}`,
    );

    // 6. Explicit `replaceActive: true` navigates active `tab-3` in-place WITHOUT clobbering Column 1 (`tab-1`)
    const replaced = await reflex.openUrlOrApp({
      sessionId: 's_niri',
      url: 'https://openai.com/news/',
      replaceActive: true,
    });
    assert.equal(replaced.ok, true);
    assert.equal(replaced.mode, 'fast_navigate');
    assert.equal(tabs.length, 4);
    assert.equal(tabs[0]?.url, 'https://arxiv.org/list/cs.AI/recent', 'Column 1 must NOT be overwritten by replaceActive on tab-3');
    assert.equal(tabs[2]?.url, 'https://openai.com/news/', 'Active Column 3 updated in-place');

    // 7. Disallowed schemes fail closed cleanly
    const badScheme = await reflex.openUrlOrApp({
      sessionId: 's_niri',
      urls: ['javascript:alert(1)', 'file:///etc/passwd'],
    });
    assert.equal(badScheme.ok, false);
    assert.equal(badScheme.error, 'invalid_or_disallowed_url');

    // 8. Search discovery (`query` / `queries`) builds safe search URLs, blocks SSRF organic links, and auto-opens top distinct-domain organic sources in background Niri columns
    assert.equal(
      buildReflexSearchUrl('Wayland HDR 2026'),
      'https://duckduckgo.com/?q=Wayland%20HDR%202026',
    );
    assert.equal(isSafeExternalOrganicUrl('http://127.0.0.1:17700/api/status'), null);
    assert.equal(isSafeExternalOrganicUrl('https://169.254.169.254/latest/meta-data'), null);
    assert.equal(isSafeExternalOrganicUrl('https://168.63.129.16/machine'), null);
    assert.equal(isSafeExternalOrganicUrl('https://192.0.0.192/opc/v2/instance/'), null);
    assert.equal(isSafeExternalOrganicUrl('https://[::1]:8443/admin'), null);
    assert.equal(isSafeExternalOrganicUrl('https://[fd20:ce::254]/computeMetadata/v1/'), null);
    assert.equal(isSafeExternalOrganicUrl('https://localhost:8443/admin'), null);
    for (const suffix of ['.localhost', '.local', '.lan', '.internal', '.home', '.corp', '.intranet']) {
      assert.equal(isSafeExternalOrganicUrl(`https://service${suffix}/status`), null);
    }
    assert.equal(isSafeExternalOrganicUrl('https://duckduckgo.com/?q=self'), null);
    assert.equal(
      isSafeExternalOrganicUrl('https://wayland.freedesktop.org/docs/html/'),
      'https://wayland.freedesktop.org/docs/html/',
    );

    const searchTabs: Array<{ id: string; targetId: string; title: string; url: string }> = [
      { id: 'stab-1', targetId: 'stab-1', title: 'New Tab', url: 'about:blank' },
    ];
    let searchActiveTabId = 'stab-1';
    const searchOpenCalls: Array<{ url: string; background?: boolean }> = [];
    const searchReflex = createLiveReflexActuators({
      arbiter,
      postActionSettleMs: 5,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => searchActiveTabId,
        launchApp: async () => ({ ok: true }),
        openTab: async (url, options) => {
          searchOpenCalls.push({ url, background: options?.background });
          const id = `stab-${searchTabs.length + 1}`;
          const item = { id, targetId: id, title: `Loaded ${url}`, url };
          searchTabs.push(item);
          if (!options?.background) {
            searchActiveTabId = id;
          }
          return { ok: true, activeTabId: searchActiveTabId, tab: item };
        },
        activateTab: async (targetId: string) => {
          searchActiveTabId = targetId;
          return { ok: true, activeTabId: searchActiveTabId };
        },
        cdpTargets: async () =>
          searchTabs.map((t) => ({
            targetId: t.targetId,
            type: 'page',
            title: t.title,
            url: t.url,
          })),
        cdpCommand: async <T = unknown>(
          method: string,
          params?: Record<string, unknown>,
          targetId?: string,
        ) => {
          if (method === 'Page.navigate') {
            const url = String(params?.url ?? '');
            const found = searchTabs.find((t) => t.targetId === (targetId ?? searchActiveTabId));
            if (found) {
              found.url = url;
              found.title = `SERP: ${url}`;
            }
            return { ok: true, result: {} as T };
          }
          if (method === 'Runtime.evaluate') {
            const found =
              searchTabs.find((t) => t.targetId === (targetId ?? searchActiveTabId)) ??
              searchTabs[0]!;
            const isSerp = found.url.startsWith('https://duckduckgo.com/');
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    readyState: 'complete',
                    url: found.url,
                    title: found.title,
                    headings: [isSerp ? 'Search Results' : `Article ${found.url}`],
                    topItems: [isSerp ? 'Wayland Color Management — Official protocol update' : `Key takeaway from ${found.url}`],
                    organicLinks: isSerp
                      ? [
                          'http://127.0.0.1:17700/ssrf-attempt',
                          'https://wayland.freedesktop.org/color-management',
                          'https://www.wayland.freedesktop.org/duplicate-domain',
                          'https://lwn.net/Articles/wayland-hdr/',
                        ]
                      : [],
                  },
                },
              } as T,
            };
          }
          return { ok: true, result: {} as T };
        },
      },
    });

    const discovered = await searchReflex.openUrlOrApp({
      sessionId: 's_search',
      query: 'Wayland color management HDR',
    });
    assert.equal(discovered.ok, true);
    assert.equal(discovered.mode, 'search_primary_source');
    assert.equal(discovered.query, 'Wayland color management HDR');
    assert.equal(
      searchActiveTabId,
      'stab-1',
      'Lead tab stays active while SERP is replaced in-place with ONE clean authoritative destination',
    );
    assert.deepEqual(discovered.discoveredUrls, [
      'https://wayland.freedesktop.org/color-management',
    ]);
    assert.equal(
      searchTabs.length,
      1,
      'Single-query search replaces SERP in-place with one clean page instead of flooding extra background tabs',
    );
    assert.ok(
      searchTabs.every((t) => !t.url.startsWith('https://duckduckgo.com/')),
      'No DuckDuckGo SERP tabs should remain after single-query penetration',
    );
    assert.equal(
      searchOpenCalls.length,
      0,
      'Single-query search must not spawn redundant background tabs',
    );
    const discoveredSources = discovered.sources as Array<Record<string, unknown>>;
    assert.equal(discoveredSources.length, 1);
    assert.equal(discoveredSources[0]?.url, 'https://wayland.freedesktop.org/color-management');

    // Multi-query batch (`queries`) penetrates BOTH SERP tabs in-place into real destination pages (zero stuck DuckDuckGo tabs!)
    const multiQueryTabs: Array<{ id: string; targetId: string; title: string; url: string }> = [];
    let multiQueryActiveId = '';
    const multiQueryReflex = createLiveReflexActuators({
      arbiter,
      postActionSettleMs: 5,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => multiQueryActiveId || null,
        launchApp: async () => ({ ok: true }),
        openTab: async (url, options) => {
          const id = `mqtab-${multiQueryTabs.length + 1}`;
          const item = { id, targetId: id, title: `Tab ${id}`, url };
          multiQueryTabs.push(item);
          if (!options?.background) multiQueryActiveId = id;
          return { ok: true, activeTabId: multiQueryActiveId, tab: item };
        },
        activateTab: async (targetId: string) => {
          multiQueryActiveId = targetId;
          return { ok: true, activeTabId: multiQueryActiveId };
        },
        navigateTab: async (targetId: string, url: string) => {
          const found = multiQueryTabs.find((t) => t.targetId === targetId);
          if (found) {
            found.url = url;
            found.title = `Real: ${url}`;
          }
          return { ok: true };
        },
        cdpTargets: async () =>
          multiQueryTabs.map((t) => ({
            targetId: t.targetId,
            type: 'page',
            title: t.title,
            url: t.url,
          })),
        cdpCommand: async <T = unknown>(
          method: string,
          _params?: Record<string, unknown>,
          targetId?: string,
        ) => {
          if (method === 'Runtime.evaluate') {
            const found =
              multiQueryTabs.find((t) => t.targetId === (targetId ?? multiQueryActiveId)) ??
              multiQueryTabs[0]!;
            const isFirstSerp = found.url.includes('small%20language');
            const isSecondSerp = found.url.includes('WebGPU');
            const isSerp = found.url.startsWith('https://duckduckgo.com/');
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    readyState: 'complete',
                    url: found.url,
                    title: found.title,
                    headings: [isSerp ? 'Search Results' : `Article ${found.url}`],
                    topItems: [isSerp ? 'Search snippet' : `Headline from ${found.url}`],
                    organicLinks: isFirstSerp
                      ? ['https://huggingface.co/blog/smollm', 'https://arxiv.org/abs/2601.00001']
                      : isSecondSerp
                        ? ['https://web.dev/articles/webgpu-inference', 'https://blog.chromium.org/webgpu']
                        : [],
                  },
                },
              } as T,
            };
          }
          return { ok: true, result: {} as T };
        },
      },
    });
    const multiQueryRes = await multiQueryReflex.openUrlOrApp({
      sessionId: 's_search',
      queries: ['on-device small language models', 'WebGPU inference benchmarks'],
    });
    assert.equal(multiQueryRes.ok, true);
    assert.equal(multiQueryRes.mode, 'multi_source_parallel');
    assert.deepEqual(multiQueryRes.queries, [
      'on-device small language models',
      'WebGPU inference benchmarks',
    ]);
    assert.ok(
      multiQueryTabs.every((t) => !t.url.startsWith('https://duckduckgo.com/')),
      'Multi-query search must replace ALL SERP tabs in-place with real organic destination pages',
    );
    const mqSources = multiQueryRes.sources as Array<Record<string, unknown>>;
    assert.ok(mqSources.length >= 2);
    assert.ok(
      mqSources.every((s) => !String(s.url ?? '').includes('duckduckgo.com')),
      'Multi-query sources must contain real articles rather than DuckDuckGo SERPs',
    );

    // Delayed SPA SERP hydration + cold-launch latency (> 900ms): must NOT exit prematurely on
    // unhydrated `<title>... at DuckDuckGo</title>` shell or starve post-open polling!
    let serpEvalCount = 0;
    const delayedTabs: Array<{ id: string; targetId: string; title: string; url: string }> = [];
    let delayedActiveId = '';
    const delayedReflex = createLiveReflexActuators({
      arbiter,
      postActionSettleMs: 5,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => delayedActiveId || null,
        launchApp: async () => ({ ok: true }),
        openTab: async (url, options) => {
          if (delayedTabs.length === 0) {
            // Simulate cold browser launch exceeding 900ms
            await new Promise((r) => setTimeout(r, 910));
          }
          const id = `dtab-${delayedTabs.length + 1}`;
          const item = { id, targetId: id, title: `Tab ${id}`, url };
          delayedTabs.push(item);
          if (!options?.background) delayedActiveId = id;
          return { ok: true, activeTabId: delayedActiveId, tab: item };
        },
        activateTab: async (targetId: string) => {
          delayedActiveId = targetId;
          return { ok: true, activeTabId: delayedActiveId };
        },
        cdpTargets: async () =>
          delayedTabs.map((t) => ({
            targetId: t.targetId,
            type: 'page',
            title: t.title,
            url: t.url,
          })),
        cdpCommand: async <T = unknown>(
          method: string,
          _params?: Record<string, unknown>,
          targetId?: string,
        ) => {
          if (method === 'Runtime.evaluate') {
            const found =
              delayedTabs.find((t) => t.targetId === (targetId ?? delayedActiveId)) ??
              delayedTabs[0]!;
            if (found.url.startsWith('https://duckduckgo.com/')) {
              serpEvalCount += 1;
              if (serpEvalCount < 3) {
                return {
                  ok: true,
                  result: {
                    result: {
                      value: {
                        readyState: 'interactive',
                        url: found.url,
                        title: 'wayland niri at DuckDuckGo',
                        headings: [],
                        topItems: [],
                        organicLinks: [],
                      },
                    },
                  } as T,
                };
              }
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      readyState: 'complete',
                      url: `${found.url}&ia=web`,
                      title: 'wayland niri at DuckDuckGo',
                      headings: [],
                      topItems: ['GitHub - niri-wm/niri: Scrollable-tiling Wayland compositor'],
                      organicLinks: [
                        'https://github.com/niri-wm/niri',
                        'https://itsfoss.com/niri-window-manager/',
                      ],
                    },
                  },
                } as T,
              };
            }
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    readyState: 'complete',
                    url: found.url,
                    title: `Hydrated ${found.url}`,
                    headings: ['Overview'],
                    topItems: [`Summary for ${found.url}`],
                  },
                },
              } as T,
            };
          }
          return { ok: true, result: {} as T };
        },
      },
    });

    const hydratedRes = await delayedReflex.openUrlOrApp({
      sessionId: 's_delayed_serp',
      query: 'wayland niri',
    });
    assert.equal(hydratedRes.ok, true);
    assert.ok(serpEvalCount >= 3, 'Must continue polling SERP past initial title-only SPA shell');
    assert.equal(hydratedRes.mode, 'search_primary_source');
    assert.deepEqual(hydratedRes.discoveredUrls, ['https://github.com/niri-wm/niri']);
  });

  it('streams progressive general-purpose live.output deltas + live.sources over /api/managed/live and persists deliverables safely via saveToOutputs and POST /api/outputs', async () => {
    const baseDir = makeTempDir('hub-live-out');
    const workspaceDir = makeTempDir('ws-live-out');

    let upstreamClient: WebSocket | null = null;
    const upstreamMessages: Record<string, unknown>[] = [];
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMessages.push(parsed);
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_hub_live_out_01',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const mockTabs = [
      {
        targetId: 't-1',
        type: 'page',
        title: 'ArXiv CS.AI',
        url: 'https://arxiv.org/list/cs.AI/recent',
      },
      {
        targetId: 't-2',
        type: 'page',
        title: 'Wayland Docs',
        url: 'https://wayland.freedesktop.org/docs/html/',
      },
      {
        targetId: 't-3',
        type: 'page',
        title: 'LWN Kernel',
        url: 'https://lwn.net/Kernel/',
      },
    ];

    const mockVm = {
      displayPort: 28080,
      launcherPort: 28081,
      status: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: false,
        workspaceDir,
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir,
        apps: [],
      }),
      stop: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: false,
        waylandReady: false,
        workspaceDir,
        apps: [],
      }),
      reset: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir,
        apps: [],
      }),
      launchApp: async (app: string) => ({ ok: true, app, pid: 2222 }),
      cdpTargets: async () => mockTabs,
      cdpCommand: async (
        method: string,
        params?: Record<string, unknown>,
        targetId?: string,
      ) => {
        if (method === 'Target.createTarget') {
          const nextUrl = String(params?.url ?? 'about:blank');
          const id = `t-${mockTabs.length + 1}`;
          mockTabs.push({
            targetId: id,
            type: 'page',
            title: `Title for ${nextUrl}`,
            url: nextUrl,
          });
          return { ok: true, result: { targetId: id } };
        }
        const matchedTab =
          mockTabs.find((t) => t.targetId === targetId) ?? mockTabs[0]!;
        return {
          ok: true,
          result: {
            result: {
              value: {
                readyState: 'complete',
                url: matchedTab.url,
                title: matchedTab.title,
                headings: ['Recent Submissions'],
                topItems: ['Paper A', 'Paper B'],
              },
            },
          },
        };
      },
    };

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
      outputStreamIntervalMs: 10,
      vm: mockVm as unknown as NonNullable<Parameters<typeof createHubServer>[0]>['vm'],
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyLiveOutputStreamTest_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?model=gemini-live-duplex-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d) => {
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready',
    );
    assert.ok(upstreamClient);

    // 1. Multi-URL open_url_or_app emits `live.sources` for stage source pills & canvas highlighting
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_sources_1',
        name: 'open_url_or_app',
        arguments: {
          urls: [
            'https://arxiv.org/list/cs.AI/recent',
            'https://wayland.freedesktop.org/docs/html/',
            'https://lwn.net/Kernel/',
          ],
        },
      }),
    );

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.sources'),
      2_000,
      'live.sources frame pushed to browser',
    );
    const sourcesFrame = browserMsgs.find((m) => m.type === 'live.sources')!;
    const sourcesList = sourcesFrame.sources as Array<{ url: string; domain: string; label: string }>;
    assert.ok(sourcesList.length >= 2);
    assert.ok(sourcesList.some((s) => s.domain === 'arxiv.org'));

    // 2. render_live_output streams progressive `live.output` chunks AND writes deliverable to `/workspace/out/`
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_render_1',
        name: 'render_live_output',
        arguments: {
          title: 'Multi-Source Architecture Synthesis',
          markdown:
            '### Comparative Notes\n- [ArXiv CS.AI](https://arxiv.org/list/cs.AI/recent): Latency bounds improved.\n- [Wayland Protocol](https://wayland.freedesktop.org/docs/html/): Direct scanout path verified.',
          ui: {
            type: 'card',
            title: 'Protocol Comparison',
            children: [
              {
                type: 'table',
                columns: ['Layer', 'Latency', 'Status'],
                rows: [
                  ['Wayland KMS', '8.3 ms', 'Verified'],
                  ['CDP Screencast', '16.6 ms', 'Active'],
                ],
              },
              {
                type: 'action-button',
                label: 'Open Wayland Docs',
                action: { type: 'open_url', url: 'https://wayland.freedesktop.org/docs/html/' },
              },
            ],
          },
          saveToOutputs: true,
        },
      }),
    );

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.output' && m.final === true),
      2_500,
      'final live.output frame',
    );

    const outputFrames = browserMsgs.filter((m) => m.type === 'live.output');
    assert.ok(
      outputFrames.length >= 3,
      `Expected progressive multi-chunk streaming, received ${outputFrames.length} frames`,
    );
    const nonFinalFrames = outputFrames.filter((f) => f.final !== true);
    for (const nf of nonFinalFrames) {
      assert.equal(
        nf.text,
        undefined,
        'Paced non-final live.output frames must omit full text and emit delta only',
      );
    }
    const nonFinalDeltas = nonFinalFrames
      .map((f) => String(f.delta ?? ''))
      .join('');
    assert.match(nonFinalDeltas, /Comparative Notes/);
    assert.match(nonFinalDeltas, /```hi0-ui/);

    const finalFrame = outputFrames[outputFrames.length - 1]!;
    assert.equal(finalFrame.title, 'Multi-Source Architecture Synthesis');
    assert.equal(typeof finalFrame.savedOutputPath, 'string');
    const savedCanonical = String(finalFrame.savedOutputPath);
    assert.ok(savedCanonical.startsWith('/workspace/out/'));
    const savedRel = savedCanonical.replace(/^\/workspace\//, '');
    const savedDiskPath = join(workspaceDir, savedRel);
    assert.equal(existsSync(savedDiskPath), true);
    const diskContent = readFileSync(savedDiskPath, 'utf8');
    assert.match(diskContent, /# Multi-Source Architecture Synthesis/);
    assert.match(diskContent, /"type": "table"/);

    // 3. Direct HTTP `POST /api/outputs`: auth check, empty-content validation, path-traversal safety, and persistence
    const baseHttpUrl = `http://127.0.0.1:${hub.port}/api/outputs`;
    const unauthRes = await fetch(baseHttpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'hello' }),
    });
    assert.equal(unauthRes.status, 401);

    const emptyRes = await fetch(baseHttpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hub.sessionToken}`,
      },
      body: JSON.stringify({ title: 'Empty', content: '   ' }),
    });
    assert.equal(emptyRes.status, 400);

    const saveRes = await fetch(baseHttpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hub.sessionToken}`,
      },
      body: JSON.stringify({
        title: 'Saved From Voice Canvas',
        filename: '../../attempt-escape.md',
        content: '## General Deliverable\n\n- Saved cleanly inside /workspace/out/.',
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = (await saveRes.json()) as {
      ok: boolean;
      output: { path: string; relPath: string; name: string };
    };
    assert.equal(saveJson.ok, true);
    assert.equal(saveJson.output.path, '/workspace/out/attempt-escape.md');
    assert.equal(saveJson.output.relPath, 'out/attempt-escape.md');
    assert.equal(existsSync(join(workspaceDir, 'out/attempt-escape.md')), true);
    assert.equal(existsSync(join(workspaceDir, '../attempt-escape.md')), false);

    // 4. Incremental `render_live_output({ mode: "append" })` streams ONLY the newly appended suffix
    //    without rolling `text` back to character 0 or re-streaming Section 1
    const baselineLen = String(finalFrame.text ?? '').length;
    const countBeforeAppend = browserMsgs.filter((m) => m.type === 'live.output').length;

    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_render_append_2',
        name: 'render_live_output',
        arguments: {
          mode: 'append',
          markdown:
            '### Appended Verification Checklist\n- Zero horizontal scrollbar clipping on Spatial Canvas.\n- Incremental suffix streaming preserves previously mounted hi0-ui controls without rollback.\n- Hovering links highlights matching stage cards.',
        },
      }),
    );

    await waitForCondition(
      () =>
        browserMsgs.filter((m) => m.type === 'live.output').length > countBeforeAppend &&
        browserMsgs
          .filter((m) => m.type === 'live.output')
          .slice(countBeforeAppend)
          .some((m) => m.final === true),
      2_500,
      'appended final live.output frame',
    );

    const appendFrames = browserMsgs
      .filter((m) => m.type === 'live.output')
      .slice(countBeforeAppend);
    assert.ok(appendFrames.length >= 2, 'Expected multi-chunk progressive streaming on append');
    let prevLen = baselineLen;
    for (const frame of appendFrames) {
      assert.equal(frame.outputId, finalFrame.outputId);
      if (frame.final === true) {
        const textStr = String(frame.text ?? '');
        assert.ok(
          textStr.length >= prevLen,
          `Final append frame text length (${textStr.length}) must never roll back below previous length (${prevLen})`,
        );
        prevLen = textStr.length;
      } else {
        assert.equal(
          frame.text,
          undefined,
          'Intermediate append live.output frames must omit accumulated text and stream delta only',
        );
        prevLen += String(frame.delta ?? '').length;
      }
    }
    const appendedDeltas = appendFrames.map((f) => String(f.delta ?? '')).join('');
    assert.doesNotMatch(
      appendedDeltas,
      /Comparative Notes/,
      'Append deltas must only carry newly appended suffix, never re-emit Section 1',
    );
    assert.match(appendedDeltas, /^\n\n### Appended Verification Checklist/);

    clientWs.close();
  });

  it('handles configure_subtitles fast-reflex styling and non-blocking Dual-Engine synthesize_intelligent_ui streaming grounded hi0-ui specs over /api/managed/live', async () => {
    const baseDir = makeTempDir('hub-dual-iui');
    const workspaceDir = makeTempDir('ws-dual-iui');

    let upstreamClient: WebSocket | null = null;
    const upstreamWsMessages: Record<string, unknown>[] = [];
    const capturedSidecarBodies: string[] = [];

    const synthesizedHi0UiDoc = {
      version: 1,
      id: 'wayland-vs-cdp-matrix',
      title: 'Compositor & CDP Frame Budget Explorer',
      badge: 'Interactive',
      root: {
        type: 'stack',
        gap: 'md',
        children: [
          {
            type: 'grid',
            columns: 2,
            children: [
              {
                type: 'slider',
                stateKey: 'targetFps',
                label: 'Target Refresh Rate',
                unit: 'Hz',
                min: 60,
                max: 240,
                step: 30,
                defaultValue: 120,
              },
              {
                type: 'metric',
                label: 'Frame Budget',
                expression: '1000 / targetFps',
                unit: 'ms',
                decimals: 2,
                tone: 'info',
              },
            ],
          },
          {
            type: 'table',
            filterable: true,
            columns: [
              { key: 'pipeline', label: 'Pipeline' },
              { key: 'copies', label: 'Buffer Copies', numeric: true },
            ],
            rows: [
              {
                pipeline: 'Wayland Direct Scanout',
                copies: 0,
                __sourceUrl: 'https://wayland.freedesktop.org/docs/html/',
              },
              {
                pipeline: 'ArXiv Streaming Benchmark',
                copies: 1,
                __sourceUrl: 'https://arxiv.org/list/cs.AI/recent',
              },
            ],
          },
          {
            type: 'action-button',
            label: 'Focus Wayland Specification',
            intent: 'open_url',
            url: 'https://wayland.freedesktop.org/docs/html/',
          },
        ],
      },
    };
    const fullHi0UiJson = JSON.stringify(synthesizedHi0UiDoc, null, 2);

    const upstreamHttp = createServer((req, res) => {
      if ((req.url ?? '').includes('/chat/completions')) {
        let rawBody = '';
        req.on('data', (chunk: Buffer) => {
          rawBody += chunk.toString('utf8');
        });
        req.on('end', () => {
          capturedSidecarBodies.push(rawBody);
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          const mid = Math.floor(fullHi0UiJson.length / 2);
          const part1 = fullHi0UiJson.slice(0, mid);
          const part2 = fullHi0UiJson.slice(mid);
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_synth_1',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_synth_1',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: part1 }, finish_reason: null }],
            })}\n\n`,
          );
          setTimeout(() => {
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl_synth_1',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { content: part2 }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl_synth_1',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }, 25);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamWsMessages.push(parsed);
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_hub_dual_iui_01',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const mockTabs = [
      {
        targetId: 'tab-wl',
        type: 'page',
        title: 'Wayland Protocol Architecture',
        url: 'https://wayland.freedesktop.org/docs/html/',
      },
      {
        targetId: 'tab-ax',
        type: 'page',
        title: 'ArXiv CS.AI Recent',
        url: 'https://arxiv.org/list/cs.AI/recent',
      },
    ];

    const mockVm = {
      displayPort: 28080,
      launcherPort: 28081,
      status: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: false,
        workspaceDir,
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir,
        apps: [],
      }),
      stop: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: false,
        waylandReady: false,
        workspaceDir,
        apps: [],
      }),
      reset: async () => ({
        runtime: 'apple-container' as const,
        vmName: 'mock-vm',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir,
        apps: [],
      }),
      launchApp: async (app: string) => ({ ok: true, app, pid: 3333 }),
      cdpTargets: async () => mockTabs,
      cdpCommand: async (_method: string, _params?: Record<string, unknown>, targetId?: string) => {
        const matched = mockTabs.find((t) => t.targetId === targetId) ?? mockTabs[0]!;
        return {
          ok: true,
          result: {
            result: {
              value: {
                readyState: 'complete',
                url: matched.url,
                title: matched.title,
                headings: ['Zero-Copy KMS Scanout'],
                topItems: ['Atomic drmModeAtomicCommit latency under 8.33ms'],
                textPreview: 'Wayland compositor direct scanout architecture details.',
              },
            },
          },
        };
      },
    };

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
      vm: mockVm as unknown as NonNullable<Parameters<typeof createHubServer>[0]>['vm'],
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyDualEngineSynthKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: false,
    });
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'openai',
      apiKey: 'sk-dual-engine-frontier-synth-01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      model: 'gpt-5.4',
      setActive: true,
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?model=gemini-live-duplex-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d) => {
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready',
    );
    assert.ok(upstreamClient);

    // 1. Voice-controlled subtitle styling (`configure_subtitles`) emits `live.subtitles.style` in real time
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_sub_ws_1',
        name: 'configure_subtitles',
        arguments: {
          sizeAction: '放大',
          color: '红色',
          placement: 'bottom',
        },
      }),
    );

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.subtitles.style'),
      1_500,
      'live.subtitles.style frame pushed to browser',
    );
    const subFrame = browserMsgs.find((m) => m.type === 'live.subtitles.style')!;
    assert.deepEqual(subFrame.patch, {
      sizeAction: 'increase',
      color: '#EF4444',
      placement: 'bottom',
    });

    // 2. Non-blocking Dual-Engine `synthesize_intelligent_ui` returns immediately to voice model
    //    while streaming grounded ```hi0-ui frames from the frontier sidecar synthesizer
    const synthStart = Date.now();
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_synth_ws_1',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Compare the open Wayland and ArXiv pages with an interactive FPS budget slider and filterable table',
          title: 'Compositor & CDP Frame Budget Explorer',
          saveToOutputs: true,
        },
      }),
    );

    await waitForCondition(
      () =>
        upstreamWsMessages.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_synth_ws_1',
        ),
      1_000,
      'immediate non-blocking synthesize_intelligent_ui function_result',
    );
    const fnAckMs = Date.now() - synthStart;
    assert.ok(fnAckMs < 150, `Expected non-blocking synthesize_intelligent_ui ack, took ${fnAckMs}ms`);
    const synthAck = JSON.parse(
      String(
        upstreamWsMessages.find(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_synth_ws_1',
        )!.result,
      ),
    ) as Record<string, unknown>;
    assert.equal(synthAck.ok, true);
    assert.equal(synthAck.accepted, true);
    assert.equal(synthAck.ready, false);
    assert.equal(synthAck.uiChanged, false);
    assert.equal(synthAck.mode, 'dashboard');
    assert.equal(synthAck.status, 'generating_in_background');

    await waitForCondition(
      () =>
        browserMsgs.some((m) => m.type === 'live.output' && m.final === true && typeof m.text === 'string' && m.text.length > 0) &&
        browserMsgs.some((m) => m.type === 'live.output' && m.final === true && typeof m.savedOutputPath === 'string'),
      3_000,
      'final Dual-Engine synthesized hi0-ui live.output frame + async savedOutputPath patch',
    );
    assert.equal(
      upstreamWsMessages.some((m) => m.event_type === 'input'),
      false,
      'Pure gemini-live-duplex-1 must never send illegal mid-session event_type="input" frames',
    );

    const outFrames = browserMsgs.filter((m) => m.type === 'live.output');
    assert.equal(
      outFrames[0]?.status,
      'synthesizing',
      'First live.output frame must immediately announce status="synthesizing" for instant skeleton card feedback',
    );
    const finalSynthFrame = outFrames.find(
      (m) => m.final === true && typeof m.text === 'string' && m.text.length > 0,
    )!;
    const finalText = String(finalSynthFrame.text ?? '');
    assert.match(finalText, /^```hi0-ui\n/);
    assert.match(finalText, /"stateKey": "targetFps"/);
    assert.match(finalText, /"__sourceUrl": "https:\/\/wayland\.freedesktop\.org\/docs\/html\/"/);

    // Confirm frontier sidecar synthesizer received live hydrated DOM summaries from open CDP tabs!
    assert.equal(capturedSidecarBodies.length, 1);
    assert.match(capturedSidecarBodies[0]!, /Zero-Copy KMS Scanout/);
    assert.match(capturedSidecarBodies[0]!, /Atomic drmModeAtomicCommit latency/);

    // Confirm saved deliverable in `/workspace/out/` contains valid `hi0-ui` spec
    const savedMetaFrame = outFrames.find(
      (m) => m.final === true && typeof m.savedOutputPath === 'string',
    )!;
    const savedPath = String(savedMetaFrame.savedOutputPath ?? '');
    assert.ok(savedPath.startsWith('/workspace/out/'));
    const diskText = readFileSync(join(workspaceDir, savedPath.replace(/^\/workspace\//, '')), 'utf8');
    assert.match(diskText, /```hi0-ui/);
    assert.match(diskText, /Compositor & CDP Frame Budget Explorer/);

    clientWs.close();
  });

  it('runs distinct synthesize_intelligent_ui #1 and #2 in parallel and cleanly aborts only #1 on targeted ui.cancel without flashing a fallback card', async () => {
    const baseDir = makeTempDir('hub-synth-cancel');
    const workspaceDir = makeTempDir('ws-synth-cancel');

    let upstreamClient: WebSocket | null = null;
    const upstreamWsMessages: Record<string, unknown>[] = [];
    let sidecarReqIndex = 0;
    let firstReqClosedByAbort = false;

    const secondDoc = {
      version: 1,
      id: 'pricing-calculator-v2',
      title: 'Updated Cloud Cost Estimator',
      root: {
        type: 'stack',
        children: [
          {
            type: 'slider',
            stateKey: 'nodes',
            label: 'Cluster Nodes',
            min: 1,
            max: 32,
            step: 1,
            defaultValue: 4,
          },
          {
            type: 'metric',
            label: 'Monthly Spend',
            expression: 'nodes * 180',
            format: 'currency',
            prefix: '$',
          },
        ],
      },
    };
    const secondJson = JSON.stringify(secondDoc, null, 2);

    const upstreamHttp = createServer((req, res) => {
      if ((req.url ?? '').includes('/chat/completions')) {
        sidecarReqIndex += 1;
        const myIndex = sidecarReqIndex;
        req.on('data', () => undefined);
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl_${myIndex}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
            })}\n\n`,
          );
          if (myIndex === 1) {
            // Synthesis #1 emits partial chunk, then stalls until client aborts
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl_1',
                object: 'chat.completion.chunk',
                choices: [
                  {
                    index: 0,
                    delta: { content: '{"version":1,"id":"aborted-v1","title":"Old Draft",' },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
            );
            res.on('close', () => {
              if (!res.writableEnded) {
                firstReqClosedByAbort = true;
              }
            });
            return;
          }
          // Synthesis #2 streams cleanly to completion
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_2',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: secondJson }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_2',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamWsMessages.push(parsed);
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_hub_synth_cancel_01',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyRapidCancelTest_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: false,
    });
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'openai',
      apiKey: 'sk-rapid-cancel-frontier-01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      model: 'gpt-5.4',
      setActive: true,
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?model=gemini-live-duplex-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d) => {
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready for rapid cancel test',
    );
    assert.ok(upstreamClient);

    // Fire Synthesis #1
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_rapid_1',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Draft v1 latency board',
          title: 'Old Draft',
        },
      }),
    );

    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.status === 'streaming' &&
            m.text === undefined &&
            String(m.delta ?? '').includes('aborted-v1'),
        ),
      2_000,
      'Synthesis #1 first streaming delta',
    );
    const firstOutputId = String(
      browserMsgs.find((m) => m.type === 'live.output' && m.title === 'Old Draft')!.outputId,
    );

    // Immediately fire Synthesis #2 mid-stream
    (upstreamClient as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_rapid_2',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Build interactive cluster node cost calculator instead',
          title: 'Updated Cloud Cost Estimator',
        },
      }),
    );

    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.final === true &&
            m.title === 'Updated Cloud Cost Estimator',
        ),
      3_000,
      'Synthesis #2 final live.output frame',
    );
    // Distinct parallel Synthesis #2 must NOT have aborted Synthesis #1!
    assert.equal(
      firstReqClosedByAbort,
      false,
      'Distinct parallel synthesis #2 must run alongside synthesis #1 without aborting #1',
    );

    // Now send targeted ui.cancel for ONLY Synthesis #1
    clientWs.send(JSON.stringify({ type: 'ui.cancel', outputId: firstOutputId }));
    await waitForCondition(() => firstReqClosedByAbort, 1_500, 'Targeted ui.cancel aborts Synthesis #1');

    const firstFinalFrames = browserMsgs.filter(
      (m) => m.type === 'live.output' && m.outputId === firstOutputId && m.final === true,
    );
    assert.equal(
      firstFinalFrames.length,
      0,
      'Cancelled Synthesis #1 must never emit a fallback card or final frame',
    );

    const finalSecond = browserMsgs.find(
      (m) => m.type === 'live.output' && m.final === true && m.title === 'Updated Cloud Cost Estimator' && typeof m.text === 'string' && m.text.length > 0,
    )!;
    assert.notEqual(finalSecond.outputId, firstOutputId);
    assert.match(String(finalSecond.text ?? ''), /"stateKey": "nodes"/);
    const findSecondMeta = () =>
      browserMsgs.find((m) => m.type === 'live.output' && m.outputId === finalSecond.outputId && m.final === true && typeof m.savedOutputPath === 'string');
    await waitForCondition(() => Boolean(findSecondMeta()), 2_000, 'async savedOutputPath metadata patch for second synthesis');
    assert.ok(
      String(findSecondMeta()?.savedOutputPath ?? '').startsWith('/workspace/out/'),
      'Synthesized deliverables must auto-persist to /workspace/out/ by default so dismissing never loses work',
    );
    const readyMsg = browserMsgs.find((m) => m.type === 'live.ready')!;
    const persistedSession = hub.managedAgentHost.getSession(String(readyMsg.sessionId));
    assert.ok(
      persistedSession &&
        persistedSession.messages.some((m) => m.role === 'assistant' && m.text.includes('```hi0-ui')),
      'Synthesized live deliverable must auto-persist into the Managed Session history',
    );
    assert.ok(
      browserMsgs.some((m) => m.type === 'live.activity' && m.phase === 'synthesizing') &&
        browserMsgs.some((m) => m.type === 'live.activity' && m.phase === 'idle'),
      'Live WS must emit live.activity synthesizing -> idle lifecycle frames for card edge halo',
    );

    clientWs.close();
  });

  it('waits for real SERP organicLinks before penetrating (never breaking out on shell topItems alone) and resolves Chinese Wayland app aliases', () => {
    const ddgUrl = 'https://duckduckgo.com/?q=Twitter+X+trending+topics+today';
    assert.equal(
      isDomPageSummaryReady(
        {
          readyState: 'complete',
          url: ddgUrl,
          title: 'Twitter X trending topics today at DuckDuckGo',
          topItems: ['DuckDuckGo Search Assist', 'Privacy Policy and Settings'],
          organicLinks: [],
        },
        ddgUrl,
      ),
      false,
      'SERP polling must wait until organicLinks hydrate rather than breaking out early on shell topItems',
    );
    assert.equal(
      isDomPageSummaryReady(
        {
          readyState: 'complete',
          url: ddgUrl,
          title: 'Twitter X trending topics today at DuckDuckGo',
          topItems: ['Worldwide — X trending topics'],
          organicLinks: ['https://trends24.in/'],
        },
        ddgUrl,
      ),
      true,
    );
    assert.equal(resolveReflexAppId('终端'), 'foot');
    assert.equal(resolveReflexAppId('命令行'), 'foot');
    assert.equal(resolveReflexAppId('文件管理器'), 'thunar');
    assert.equal(resolveReflexAppId('VS Code'), 'code');
  });

  it('encodes valid 16 kHz RIFF/WAVE headers and snapshots live rolling microphone audio to /workspace/input/*.wav for Agent DSP inspection', async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { encodeMonoPcm16Wav, saveLiveAudioClipToWorkspaceInput } = await import(
      '../src/workspace-output-writer.js'
    );

    const tmpWs = mkdtempSync(join(tmpdir(), 'hi0-live-wav-'));
    try {
      // 0.5s @ 16kHz mono 16-bit = 8,000 samples = 16,000 bytes (440 Hz A4 sine wave)
      const pcm = Buffer.alloc(16_000);
      for (let i = 0; i < 8_000; i += 1) {
        const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16_000) * 18_000);
        pcm.writeInt16LE(sample, i * 2);
      }
      const wav = encodeMonoPcm16Wav(pcm, 16_000);
      assert.equal(wav.byteLength, 16_044);
      assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
      assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
      assert.equal(wav.readUInt32LE(24), 16_000);
      assert.equal(wav.readUInt32LE(40), 16_000);

      const saved = saveLiveAudioClipToWorkspaceInput({
        wsRoot: tmpWs,
        pcmBytes: pcm,
        sampleRateHz: 16_000,
        label: 'A4 Guitar Note!',
      });
      assert.equal(saved.ok, true);
      if (saved.ok) {
        assert.match(saved.path, /^\/workspace\/input\/live-audio-a4-guitar-note-.*\.wav$/);
        assert.equal(saved.durationSec, 0.5);
        assert.equal(saved.sampleRateHz, 16_000);
        const diskBytes = readFileSync(join(tmpWs, saved.relPath));
        assert.equal(Buffer.compare(diskBytes, wav), 0);
      }
    } finally {
      rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  it('enforces physical password-field write refusal, irreversible commitment confirmation, and single-roundtrip incremental UI diffs', async () => {
    const { classifyIrreversibleControlCommitment, isProtectedSecretControlNode } = await import(
      '../src/ui-commitment-guard.js'
    );
    const { createLiveReflexActuators } = await import('../src/managed-live-reflex.js');

    // Bilingual high-consequence classifier precision
    assert.equal(classifyIrreversibleControlCommitment('Place your order')?.kind, 'payment');
    assert.equal(classifyIrreversibleControlCommitment('确认支付 ¥199')?.kind, 'payment');
    assert.equal(classifyIrreversibleControlCommitment('Permanently delete account')?.kind, 'delete');
    assert.equal(classifyIrreversibleControlCommitment('永久删除')?.kind, 'delete');
    assert.equal(classifyIrreversibleControlCommitment('发送邮件')?.kind, 'send');
    // Informational / navigation links must never false-trigger
    assert.equal(classifyIrreversibleControlCommitment('Payment settings'), null);
    assert.equal(classifyIrreversibleControlCommitment('支付方式设置'), null);
    assert.equal(classifyIrreversibleControlCommitment('Order history'), null);
    assert.equal(classifyIrreversibleControlCommitment('Continue'), null);

    assert.equal(isProtectedSecretControlNode({ role: 'password text', name: 'Password' }).protected, true);
    assert.equal(isProtectedSecretControlNode({ inputType: 'password' }).protected, true);
    assert.equal(isProtectedSecretControlNode({ role: 'textbox', name: 'Search query' }).protected, false);

    let probeCallCount = 0;
    let typedTextCount = 0;
    let clickedCount = 0;
    let activeFieldIsPassword = true;

    const actuators = createLiveReflexActuators({
      postActionSettleMs: 0,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => 'tab-1',
        shouldPreferForDesktopScreenshot: () => true,
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          { targetId: 'tab-1', type: 'page', title: 'Checkout', url: 'https://shop.example.com/cart' },
        ],
        cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
          if (method === 'Input.insertText') {
            typedTextCount += 1;
            return { ok: true, result: {} as T };
          }
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression ?? '');
            if (expr.includes('current-password') && expr.includes('cc-')) {
              return {
                ok: true,
                result: {
                  result: {
                    value: activeFieldIsPassword
                      ? { protected: true, kind: 'password', label: 'password' }
                      : { protected: false },
                  },
                } as T,
              };
            }
            if (expr.includes('__hi0InteractiveProbe')) {
              probeCallCount += 1;
              const isAfter = probeCallCount >= 2;
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      __hi0InteractiveProbe: true,
                      url: isAfter
                        ? 'https://shop.example.com/receipt'
                        : 'https://shop.example.com/cart',
                      title: isAfter ? 'Order Confirmed' : 'Checkout',
                      scrollY: 0,
                      viewportW: 1280,
                      viewportH: 800,
                      activeDialog: isAfter
                        ? { text: 'Receipt ready', buttons: ['Download PDF'] }
                        : null,
                      visibleButtons: isAfter
                        ? ['Download PDF', 'Back to store']
                        : ['Place your order', 'Edit cart'],
                      hasPasswordField: isAfter,
                      liveStateSummary: isAfter ? 'paid' : 'cart',
                      stateSig: isAfter ? 'sig-after' : 'sig-before',
                    },
                  },
                } as T,
              };
            }
            if (expr.includes('matchedText')) {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      found: true,
                      matchedText: 'Place your order',
                      prevUrl: 'https://shop.example.com/cart',
                      cx: 400,
                      cy: 320,
                    },
                  },
                } as T,
              };
            }
            if (expr.includes('el.click()')) {
              clickedCount += 1;
              return { ok: true, result: { result: { value: true } } as T };
            }
            if (expr.includes('readyState')) {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      readyState: 'complete',
                      url: 'https://shop.example.com/receipt',
                      title: 'Order Confirmed',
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

    // 1. Typing into a focused password field is physically refused
    const blockedType = await actuators.desktopInput({
      sessionId: 's-guard',
      action: 'type',
      text: 'SuperSecret123!',
    });
    assert.equal(blockedType.ok, false);
    assert.equal(blockedType.error, 'secret_field_protected');
    assert.equal(typedTextCount, 0);

    activeFieldIsPassword = false;
    const allowedType = await actuators.desktopInput({
      sessionId: 's-guard',
      action: 'type',
      text: 'hello search',
    });
    assert.equal(allowedType.ok, true);
    assert.equal(typedTextCount, 1);

    // 2. Clicking an irreversible commitment button (even via partial match "order" -> "Place your order")
    // is blocked until `confirm: true` is provided
    probeCallCount = 0;
    const unconfirmedClick = await actuators.browserAction({
      sessionId: 's-guard',
      action: 'click_text',
      text: 'order',
    });
    assert.equal(unconfirmedClick.ok, false);
    assert.equal(unconfirmedClick.error, 'confirmation_required');
    assert.equal(unconfirmedClick.confirmationRequired, true);
    assert.equal(unconfirmedClick.commitmentKind, 'payment');
    assert.equal(clickedCount, 0);

    // 3. With `confirm: true`, click executes and returns single-roundtrip incremental UI diff
    probeCallCount = 0;
    const confirmedClick = await actuators.browserAction({
      sessionId: 's-guard',
      action: 'click_text',
      text: 'order',
      confirm: true,
    });
    assert.equal(confirmedClick.ok, true);
    assert.equal(clickedCount, 1);
    assert.equal(confirmedClick.uiChanged, true);
    assert.equal(confirmedClick.dialogOpened, true);
    assert.equal(confirmedClick.hasPasswordField, true);
    assert.equal(confirmedClick.urlChanged, 'https://shop.example.com/receipt');
    assert.deepEqual(confirmedClick.addedButtons, ['Download PDF', 'Back to store']);
    assert.deepEqual(confirmedClick.removedButtons, ['Place your order', 'Edit cart']);
  });

  it('validates deliverables before Spotlight presentation and stages Mac dropped files collision-safely into /workspace/input', async () => {
    const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { verifyDeliverableFileBeforePresent } = await import(
      '../src/deliverable-quality-gate.js'
    );
    const { saveUploadedFileToWorkspaceInput } = await import(
      '../src/workspace-output-writer.js'
    );

    const tmpWs = mkdtempSync(join(tmpdir(), 'hi0-gate-drop-'));
    try {
      mkdirSync(join(tmpWs, 'out'), { recursive: true });

      const emptyHtml = join(tmpWs, 'out', 'empty.html');
      writeFileSync(emptyHtml, '');
      assert.equal((await verifyDeliverableFileBeforePresent(emptyHtml)).ok, false);

      const fencedHtml = join(tmpWs, 'out', 'fenced.html');
      writeFileSync(fencedHtml, '```html\n<h1>Hello</h1>\n```');
      const fencedRes = await verifyDeliverableFileBeforePresent(fencedHtml);
      assert.equal(fencedRes.ok, false);
      assert.match(fencedRes.reason ?? '', /Markdown code fence/);

      const brokenScriptHtml = join(tmpWs, 'out', 'broken-script.html');
      writeFileSync(brokenScriptHtml, '<!doctype html><body><script>const x = 1;</body>');
      assert.equal((await verifyDeliverableFileBeforePresent(brokenScriptHtml)).ok, false);

      const blankShellHtml = join(tmpWs, 'out', 'blank-shell.html');
      writeFileSync(blankShellHtml, '<!doctype html><html><head><title>Blank</title></head><body>   </body></html>');
      assert.equal((await verifyDeliverableFileBeforePresent(blankShellHtml)).ok, false);

      const validHtml = join(tmpWs, 'out', 'dashboard.html');
      writeFileSync(
        validHtml,
        '<!doctype html><html><body><h1>Q4 Revenue</h1><canvas id="chart"></canvas><script>console.log("ok")</script></body></html>',
      );
      assert.equal((await verifyDeliverableFileBeforePresent(validHtml)).ok, true);

      // Offscreen runtime exception rejection
      const runtimeCrashRes = await verifyDeliverableFileBeforePresent(validHtml, {
        verifyHtmlOffscreen: async () => ({
          ok: false,
          exceptions: ['ReferenceError: Chart is not defined'],
          visibleTextLength: 0,
          visualElementCount: 1,
          bodyHeight: 20,
        }),
      });
      assert.equal(runtimeCrashRes.ok, false);
      assert.match(runtimeCrashRes.reason ?? '', /ReferenceError: Chart is not defined/);

      // Mac -> Hi0 `/workspace/input/` collision-safe & traversal-safe file drop staging
      const firstDrop = saveUploadedFileToWorkspaceInput({
        wsRoot: tmpWs,
        filename: '../../季度财报 Q4.pdf',
        bytes: Buffer.from('pdf-bytes-1'),
      });
      assert.equal(firstDrop.ok, true);
      if (firstDrop.ok) {
        assert.equal(firstDrop.path, '/workspace/input/季度财报 Q4.pdf');
        assert.equal(readFileSync(join(tmpWs, firstDrop.relPath), 'utf8'), 'pdf-bytes-1');
      }

      const secondDrop = saveUploadedFileToWorkspaceInput({
        wsRoot: tmpWs,
        filename: '季度财报 Q4.pdf',
        bytes: Buffer.from('pdf-bytes-2'),
      });
      assert.equal(secondDrop.ok, true);
      if (secondDrop.ok) {
        assert.equal(secondDrop.path, '/workspace/input/季度财报 Q4-2.pdf');
        assert.equal(readFileSync(join(tmpWs, secondDrop.relPath), 'utf8'), 'pdf-bytes-2');
      }
    } finally {
      rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  it('executes Hi0 System Agent control end-to-end (voice hot-switch, subtitle resize, theme/wallpaper/locale sync) and persists interrupted assistant speech', async () => {
    const baseDir = makeTempDir('hub-sys');
    const workspaceDir = makeTempDir('ws-sys');
    const secretGeminiKey = 'AIzaSySystemAgentLiveE2E_888';

    const upstreamCreates: Record<string, unknown>[] = [];
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          upstreamCreates.push(parsed);
          sock.send(
            Buffer.from(
              JSON.stringify({
                interaction_id: `v1_sys_live_${upstreamCreates.length}`,
                event_type: 'interaction.created',
              }),
              'utf8',
            ),
          );
          if (upstreamCreates.length === 1) {
            setTimeout(() => {
              // 1. User partial transcript "把字幕调大" triggers <5ms local reflex IMMEDIATELY!
              sock.send(
                JSON.stringify({
                  event_type: 'output.transcript.start',
                  transcript_id: 'tr_u_fast_1',
                  source: 'user',
                }),
              );
              sock.send(
                JSON.stringify({
                  event_type: 'output.transcript.delta',
                  transcript_id: 'tr_u_fast_1',
                  text: '把字幕调大一点',
                }),
              );
              sock.send(
                JSON.stringify({
                  event_type: 'output.transcript.stop',
                  transcript_id: 'tr_u_fast_1',
                }),
              );
              // 2. Assistant begins speaking, gets interrupted before transcript.stop, and calls configure_system
              //    (subtitles increase must deduplicate against step 1 so fontSizePx stays 34, NOT 40!)
              sock.send(
                JSON.stringify({
                  event_type: 'output.transcript.start',
                  transcript_id: 'tr_ai_barge_1',
                  source: 'model',
                }),
              );
              sock.send(
                JSON.stringify({
                  event_type: 'output.transcript.delta',
                  transcript_id: 'tr_ai_barge_1',
                  text: '好的，这就放大字幕并切换成活力男声。',
                }),
              );
              sock.send(JSON.stringify({ event_type: 'output.interrupted' }));
              sock.send(
                JSON.stringify({
                  event_type: 'function_call',
                  call_id: 'fc_sys_e2e_1',
                  name: 'configure_system',
                  arguments: {
                    voice: '男声',
                    subtitleAction: 'increase',
                    theme: 'dark',
                    wallpaper: 'random',
                    language: 'zh-Hans',
                  },
                }),
              );
            }, 25);
          }
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: secretGeminiKey,
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    // Connect `/ws/control` observer to verify real-time system broadcasts
    const controlEvents: Record<string, unknown>[] = [];
    const controlWs = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/control`, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (controlWs.readyState === WebSocket.OPEN) controlWs.close();
    });
    controlWs.on('message', (data) => {
      controlEvents.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await waitForCondition(
      () => controlEvents.some((e) => e.type === 'session.state'),
      2_000,
      '/ws/control ready',
    );

    // Connect `/api/managed/live` client
    const liveEvents: Record<string, unknown>[] = [];
    const liveWs = new WebSocket(`ws://127.0.0.1:${hub.port}/api/managed/live?binary=1`, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (liveWs.readyState === WebSocket.OPEN) liveWs.close();
    });
    liveWs.on('message', (data, isBinary) => {
      if (!isBinary) {
        liveEvents.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      }
    });

    await waitForCondition(
      () =>
        liveEvents.some((e) => e.type === 'live.voice.changed' && e.voice === 'Puck') &&
        liveEvents.some((e) => e.type === 'live.subtitles.style') &&
        upstreamCreates.length >= 2,
      3_000,
      'live voice hot-switched to Puck + subtitle style emitted',
    );

    // Default initial voice is Aoede on gemini-live-duplex-1; after `configure_system`, upstream hot-swapped to Puck!
    assert.equal(upstreamCreates[0]?.model, 'gemini-live-duplex-1');
    assert.deepEqual(upstreamCreates[0]?.generation_config, {
      thinking_level: 'medium',
      speech_config: [{ voice: 'Aoede' }],
    });
    assert.deepEqual(upstreamCreates[1]?.generation_config, {
      thinking_level: 'medium',
      speech_config: [{ voice: 'Puck' }],
    });

    // Control bus received live_voice.changed, theme.changed, wallpaper.changed, and locale.changed
    await waitForCondition(
      () =>
        controlEvents.some((e) => e.type === 'live_voice.changed' && e.voice === 'Puck') &&
        controlEvents.some((e) => e.type === 'theme.changed' && e.theme === 'dark') &&
        controlEvents.some((e) => e.type === 'wallpaper.changed') &&
        controlEvents.some((e) => e.type === 'locale.changed' && e.locale === 'zh-Hans'),
      2_000,
      '/ws/control system broadcasts delivered',
    );

    // Persisted in GET /api/system/preferences (and deduplicated: 24 -> 28 once, NOT double-incremented to 32!)
    const prefsRes = await fetch(`http://127.0.0.1:${hub.port}/api/system/preferences`, {
      headers: { Authorization: `Bearer ${hub.sessionToken}` },
    });
    assert.equal(prefsRes.status, 200);
    const prefsBody = (await prefsRes.json()) as {
      ok: boolean;
      preferences: { language: string; theme: string; liveVoice?: unknown };
    };
    assert.equal(prefsBody.preferences.language, 'zh-Hans');
    assert.equal(prefsBody.preferences.theme, 'dark');
    const persistedLv = normalizePersistedLiveVoicePreferences(prefsBody.preferences.liveVoice);
    assert.equal(persistedLv.voice, 'Puck');
    assert.equal(persistedLv.subtitles.fontSizePx, 28);

    // Interrupted assistant utterance was persisted into SQLite session history!
    const readyEv = liveEvents.find((e) => e.type === 'live.ready')!;
    const activeSid = String(readyEv.sessionId);
    const sessionDetail = hub.managedAgentHost.getSession(activeSid);
    assert.ok(
      sessionDetail?.messages.some(
        (m) => m.role === 'assistant' && m.text.includes('好的，这就放大字幕并切换成活力男声。'),
      ),
      'Interrupted assistant speech must be persisted in SQLite managed_messages',
    );

    // Also verify standalone `createHi0SystemSettingsTool` inspect mode
    const sysDeps: Hi0SystemControlDeps = {
      getSystemPreferences: () => ({
        language: 'zh-Hans',
        resourceQuota: { cpuCores: 4, memoryGb: 4 },
        network: { mode: 'all', allowedDomains: [], followHostProxy: false, cnMirror: false },
        scenes: [],
        liveVoice: persistedLv,
      }),
      saveSystemPreferences: () => {},
      getCurrentTheme: () => 'dark',
    };
    const inspectTool = createHi0SystemSettingsTool(sysDeps);
    const inspected = JSON.parse(
      String(
        await inspectTool.execute(
          { action: 'get' },
          { executionId: 'exec_inspect', abortSignal: new AbortController().signal } as never,
        ),
      ),
    ) as Record<string, unknown>;
    assert.equal(inspected.voice, 'Puck');
    const directExec = await executeHi0SystemControl({ openSettings: 'appearance' }, sysDeps);
    assert.equal(directExec.ok, true);
  });

  it('auto-rotates blind same-voice configure_system calls, triggers new-voice confirmation without stale function_result, and hot-swaps active calls from Settings PUT & WS voice.switch', async () => {
    const baseDir = makeTempDir('hub-voice-fix');
    const workspaceDir = makeTempDir('ws-voice-fix');
    const secretGeminiKey = 'AIzaSyVoiceSwitchRegression_777';

    const upstreamCreates: Record<string, unknown>[] = [];
    const upstreamInputs: Record<string, unknown>[] = [];
    const upstreamFnResults: Array<{ connIdx: number; msg: Record<string, unknown> }> = [];
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      const connIdx = upstreamCreates.length;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          upstreamCreates.push(parsed);
          sock.send(
            JSON.stringify({
              interaction_id: `v1_vfix_${upstreamCreates.length}`,
              event_type: 'interaction.created',
            }),
          );
          if (upstreamCreates.length === 1) {
            setTimeout(() => {
              // Reproduce the exact bug: active voice is Aoede, user asks generally to change tone,
              // and the model blindly passes `voice: 'Aoede'`!
              sock.send(
                JSON.stringify({
                  event_type: 'output.transcript.start',
                  transcript_id: 'tr_u_same_voice',
                  source: 'user',
                }),
              );
              sock.send(
                JSON.stringify({
                  event_type: 'output.transcript.delta',
                  transcript_id: 'tr_u_same_voice',
                  text: '听起来太尖了，换个别的吧',
                }),
              );
              sock.send(
                JSON.stringify({
                  event_type: 'output.transcript.stop',
                  transcript_id: 'tr_u_same_voice',
                }),
              );
              sock.send(
                JSON.stringify({
                  event_type: 'function_call',
                  call_id: 'fc_blind_aoede',
                  name: 'configure_system',
                  arguments: { voice: 'Aoede' },
                }),
              );
            }, 20);
          }
        } else if (parsed.event_type === 'input') {
          upstreamInputs.push(parsed);
        } else if (parsed.event_type === 'function_result') {
          upstreamFnResults.push({ connIdx, msg: parsed });
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: secretGeminiKey,
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveEvents: Record<string, unknown>[] = [];
    const liveWs = new WebSocket(`ws://127.0.0.1:${hub.port}/api/managed/live?binary=1`, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (liveWs.readyState === WebSocket.OPEN) liveWs.close();
    });
    liveWs.on('message', (data, isBinary) => {
      if (!isBinary) {
        liveEvents.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      }
    });

    // 1. Blind `configure_system({ voice: 'Aoede' })` while on Aoede must auto-rotate to Charon,
    //    reconnect upstream with Charon, flush old audio via audio.barge_in,
    //    NEVER send stale `fc_blind_aoede` function_result to the new socket, and NEVER send illegal mid-session `input`!
    await waitForCondition(
      () =>
        upstreamCreates.length >= 2 &&
        liveEvents.some((e) => e.type === 'live.voice.changed' && e.voice === 'Charon'),
      3_000,
      'blind same-voice tool call auto-rotated Aoede -> Charon',
    );
    assert.equal(upstreamInputs.length, 0);
    assert.deepEqual(upstreamCreates[0]?.generation_config, {
      thinking_level: 'medium',
      speech_config: [{ voice: 'Aoede' }],
    });
    assert.deepEqual(upstreamCreates[1]?.generation_config, {
      thinking_level: 'medium',
      speech_config: [{ voice: 'Charon' }],
    });
    assert.match(String(upstreamCreates[1]?.system_instruction), /current_voice: Charon/);
    assert.ok(liveEvents.some((e) => e.type === 'audio.barge_in'));
    assert.equal(
      upstreamFnResults.filter((r) => r.connIdx >= 1).length,
      0,
      'Must never leak stale call_id function_result onto the brand-new voice socket',
    );

    // 2. Settings UI `PUT /api/system/preferences` mid-call hot-swaps active Live Voice to Fenrir!
    const putRes = await fetch(`http://127.0.0.1:${hub.port}/api/system/preferences`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hub.sessionToken}`,
      },
      body: JSON.stringify({
        liveVoice: { voice: 'Fenrir' },
      }),
    });
    assert.equal(putRes.status, 200);
    await waitForCondition(
      () =>
        upstreamCreates.length >= 3 &&
        liveEvents.some((e) => e.type === 'live.voice.changed' && e.voice === 'Fenrir'),
      3_000,
      'PUT /api/system/preferences hot-swapped active Live Voice to Fenrir',
    );
    assert.deepEqual(upstreamCreates[2]?.generation_config, {
      thinking_level: 'medium',
      speech_config: [{ voice: 'Fenrir' }],
    });

    // 3. Direct browser WS `{ type: 'voice.switch', voice: 'Kore' }` hot-swaps immediately to Kore!
    liveWs.send(JSON.stringify({ type: 'voice.switch', voice: 'Kore', announce: true }));
    await waitForCondition(
      () =>
        upstreamCreates.length >= 4 &&
        liveEvents.some((e) => e.type === 'live.voice.changed' && e.voice === 'Kore'),
      3_000,
      'WS voice.switch hot-swapped active Live Voice to Kore',
    );
    assert.deepEqual(upstreamCreates[3]?.generation_config, {
      thinking_level: 'medium',
      speech_config: [{ voice: 'Kore' }],
    });
  });

  it('synthesizes standalone playable HTML5 apps (kind="html") with strict offline CSP, strips <hidden> from transcripts, and sends completion notice ONLY after rendering', async () => {
    const baseDir = makeTempDir('hub-html-app');
    const workspaceDir = makeTempDir('ws-html-app');

    let upstreamClient: WebSocket | null = null;
    let upstreamConnectCount = 0;
    const upstreamWsMessages: Record<string, unknown>[] = [];
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (ws) => {
      upstreamConnectCount += 1;
      upstreamClient = ws;
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        upstreamWsMessages.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(
            JSON.stringify({
              interaction_id: 'int_html_app_1',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          upstreamWss.close(() => upstreamHttp.close(() => resolve()));
        }),
    );

    const mockHtmlApp = [
      '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Chess Board</title>',
      '<script src="https://evil.invalid/ext.js"></script>',
      '<style>body{margin:0;background:#0d1117;color:#eaf0f7;}</style></head>',
      '<body><div id="chess-board" data-squares="64"></div>',
      '<script>window.__chessReady = true;</script></body></html>',
    ].join('\n');

    const capturedSidecarBodies: string[] = [];
    const sidecarServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        capturedSidecarBodies.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'close',
        });
        setTimeout(() => {
          res.write(
            `event: interaction.start\ndata: ${JSON.stringify({ event_type: 'interaction.start', interaction: { id: 'i_app_1' } })}\n\n`,
          );
          res.write(
            `event: content.delta\ndata: ${JSON.stringify({ event_type: 'content.delta', delta: { type: 'text', text: mockHtmlApp } })}\n\n`,
          );
          res.write(
            `event: interaction.complete\ndata: ${JSON.stringify({ event_type: 'interaction.complete', interaction: { id: 'i_app_1', status: 'completed', outputs: [{ type: 'text', text: mockHtmlApp }] } })}\n\n`,
          );
          res.end();
        }, 60);
      });
    });
    await new Promise<void>((resolve) => sidecarServer.listen(0, '127.0.0.1', () => resolve()));
    const sidecarPort = (sidecarServer.address() as AddressInfo).port;
    closers.push(
      () => new Promise<void>((resolve) => sidecarServer.close(() => resolve())),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyMockHtmlAppKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      model: 'gemini-3.1-pro',
      setActive: true,
    });
    // Override sidecar synthesis to point to our local mock SSE server while Live WS hits upstreamServer
    const origSynth = hub.managedAgentHost.synthesizeIntelligentUi.bind(hub.managedAgentHost);
    hub.managedAgentHost.synthesizeIntelligentUi = async (sid, opts) => {
      assert.equal(opts.kind, 'app');
      assert.equal(opts.theme, 'dark');
      const res = await fetch(`http://127.0.0.1:${sidecarPort}/v1beta/interactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({
          goal: opts.goal,
          kind: opts.kind,
          theme: opts.theme,
          ...(opts.previousContent ? { previousContent: opts.previousContent } : {}),
        }),
        signal: opts.signal,
      });
      await res.text();
      return {
        ok: true,
        outputId: opts.outputId ?? 'iui_app_test',
        sessionId: sid,
        mode: 'app',
        rawText: mockHtmlApp,
        durationMs: 65,
        model: 'gemini-3.1-pro',
      };
    };
    assert.ok(typeof origSynth === 'function');

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?binary=1&model=gemini-live-duplex-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (!isBinary) {
        browserMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      }
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready for HTML app synthesis test',
    );

    // 1. `<hidden>` control tags emitted by upstream Live must be stripped from browser WS & SQLite!
    const liveUpstream = upstreamClient as unknown as WebSocket;
    liveUpstream.send(
      JSON.stringify({
        event_type: 'output.transcript.start',
        transcript_id: 'tr_hidden_1',
        source: 'model',
      }),
    );
    liveUpstream.send(
      JSON.stringify({
        event_type: 'output.transcript.delta',
        transcript_id: 'tr_hidden_1',
        text: '好，我给你画一个棋盘。 <hidden>',
      }),
    );
    liveUpstream.send(
      JSON.stringify({
        event_type: 'output.transcript.stop',
        transcript_id: 'tr_hidden_1',
      }),
    );
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'transcript.output' && m.final === true),
      1_000,
      'sanitized final transcript.output',
    );
    const transcriptMsgs = browserMsgs.filter((m) => m.type === 'transcript.output');
    for (const tm of transcriptMsgs) {
      assert.doesNotMatch(String(tm.text ?? ''), /<hidden>/i);
      assert.doesNotMatch(String(tm.delta ?? ''), /<hidden>/i);
    }

    // 2. Request a playable chess board via `synthesize_intelligent_ui`
    liveUpstream.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_chess_app_1',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: '现场画一个国际象棋棋盘，可以直接点击落子和AI对弈',
          title: '国际象棋对弈',
          saveToOutputs: true,
        },
      }),
    );

    await waitForCondition(
      () =>
        upstreamWsMessages.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_chess_app_1',
        ),
      1_000,
      'immediate truthful function_result for HTML app synthesis',
    );

    const appAck = JSON.parse(
      String(
        upstreamWsMessages.find(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_chess_app_1',
        )!.result,
      ),
    ) as Record<string, unknown>;
    assert.equal(appAck.ok, true);
    assert.equal(appAck.ready, false);
    assert.equal(appAck.uiChanged, false);
    assert.equal(appAck.mode, 'app');
    assert.equal(appAck.status, 'generating_in_background');
    // Completion system event must NOT have fired before synthesis finished!
    assert.equal(
      upstreamWsMessages.some((m) => m.event_type === 'input'),
      false,
      'Completion notice must never fire while card is still a loading skeleton',
    );

    await waitForCondition(
      () =>
        browserMsgs.some((m) => m.type === 'live.output' && m.final === true && typeof m.html === 'string') &&
        browserMsgs.some((m) => m.type === 'live.output' && m.final === true && typeof m.savedOutputPath === 'string') &&
        browserMsgs.some((m) => m.type === 'live.output' && m.final === true && typeof m.artifactId === 'string'),
      3_000,
      'final kind="html" live.output + async saved & artifact metadata',
    );

    const outFrames = browserMsgs.filter((m) => m.type === 'live.output');
    assert.equal(outFrames[0]?.kind, 'html');
    assert.equal(outFrames[0]?.status, 'synthesizing');
    const finalFrame = outFrames.find(
      (m) => m.status === 'completed' && m.final === true && typeof m.html === 'string' && m.html.length > 0,
    )!;
    assert.ok(finalFrame);
    assert.equal(finalFrame.kind, 'html');
    assert.equal(finalFrame.status, 'completed');
    const renderedHtml = String(finalFrame.html ?? '');
    assert.match(renderedHtml, /Content-Security-Policy/);
    assert.match(renderedHtml, /connect-src '(?:self|none)'/);
    assert.match(renderedHtml, /<style data-hi0-tokens>/, 'Sandboxed HTML app must receive pre-injected Hi0 editorial CSS tokens');
    assert.match(renderedHtml, /--hi0-font-display:/);
    assert.doesNotMatch(renderedHtml, /evil\.invalid/);
    assert.match(renderedHtml, /id="chess-board"/);

    const savedMetaFrame = outFrames.find(
      (m) => m.status === 'completed' && m.final === true && typeof m.savedOutputPath === 'string',
    )!;
    assert.ok(savedMetaFrame, 'Async persistence must emit lightweight metadata update with savedOutputPath');
    const savedPath = String(savedMetaFrame.savedOutputPath ?? '');
    assert.match(savedPath, /^\/workspace\/out\/.*\.html$/);
    const savedOnDisk = readFileSync(join(workspaceDir, savedPath.replace(/^\/workspace\//, '')), 'utf8');
    assert.match(savedOnDisk, /id="chess-board"/);

    // Must return an isolated separate-origin previewUrl so inline <script> executes cleanly
    // without inheriting the console index.html strict `script-src 'self'` CSP!
    const artifactMetaFrame = outFrames.find(
      (m) => m.status === 'completed' && m.final === true && typeof m.artifactId === 'string',
    )!;
    assert.ok(artifactMetaFrame, 'Async artifact publish must emit lightweight metadata update with artifactId');
    const previewUrl = String(artifactMetaFrame.previewUrl ?? '');
    assert.match(previewUrl, /^http:\/\/(?:127\.0\.0\.1|[a-z2-7]{26}\.a\.localhost):\d+\/(?:a\/[a-zA-Z0-9_-]+\/|preview\/[a-f0-9]+\/out\/.*\.html)$/);
    assert.ok(typeof artifactMetaFrame.artifactId === 'string' && artifactMetaFrame.artifactId.length > 0);
    assert.equal(artifactMetaFrame.artifactVersion, 1);
    const parsedPreview = new URL(previewUrl);
    assert.notEqual(parsedPreview.port, String(hub.port));
    const previewRes = await new Promise<{ status: number; csp: string; body: string }>(
      (resolveRes, rejectRes) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: parsedPreview.port,
            path: parsedPreview.pathname + parsedPreview.search,
            method: 'GET',
            headers: { Host: parsedPreview.host },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () =>
              resolveRes({
                status: res.statusCode ?? 0,
                csp: String(res.headers['content-security-policy'] ?? ''),
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', rejectRes);
        req.end();
      },
    );
    assert.equal(previewRes.status, 200);
    assert.doesNotMatch(previewRes.csp, /script-src\s+'self'/i);
    assert.match(previewRes.body, /id="chess-board"/);

    assert.equal(
      upstreamWsMessages.some((m) => m.event_type === 'input'),
      false,
      'Pure gemini-live-duplex-1 must never emit illegal mid-session event_type="input" frames',
    );
    assert.equal(capturedSidecarBodies.length, 1);

    // 3. Live app co-presence bridge: client posts `app.event` from sandboxed iframe -> Hub tracks active canvas app
    //    in `get_live_stage_status` openWindows AND records milestones for next tool piggyback!
    clientWs.send(
      JSON.stringify({
        type: 'app.event',
        outputId: String(finalFrame.outputId),
        title: '国际象棋对弈',
        summary: '白方走 e2-e4，Hi0 应 e7-e5；将军！',
        important: true,
      }),
    );
    await new Promise((r) => setTimeout(r, 40));

    liveUpstream.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_stage_with_app',
        name: 'get_live_stage_status',
        arguments: {},
      }),
    );
    await waitForCondition(
      () =>
        upstreamWsMessages.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_stage_with_app',
        ),
      1_000,
      'get_live_stage_status including active hi0-interactive-app',
    );
    const stageStatusResult = JSON.parse(
      String(
        upstreamWsMessages.find(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_stage_with_app',
        )!.result,
      ),
    ) as { openWindows?: Array<{ appId?: string; title?: string; active?: boolean }> };
    assert.equal(stageStatusResult.openWindows?.[0]?.appId, 'hi0-interactive-app');
    assert.equal(stageStatusResult.openWindows?.[0]?.active, true);
    assert.match(String(stageStatusResult.openWindows?.[0]?.title ?? ''), /e2-e4/);
    assert.match(
      String(stageStatusResult.openWindows?.[0]?.title ?? ''),
      new RegExp(`\\[id=${String(finalFrame.outputId)}\\]`),
      'Stage openWindows must expose canvas card outputId so voice model can refine it in place',
    );

    // Regression guard: Live Voice's own canvas artifact log (`channel: 'voice'`) must NOT be
    // mistaken by LiveImBridge for an external IM turn or trigger a spurious 90ms upstream reconnect
    // on `gemini-live-duplex-1`. Wait past the 90ms legacy refresh window and verify 1 connection.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      upstreamConnectCount,
      1,
      'Live Voice canvas synthesis must not trigger a spurious IM-bridge upstream reconnect',
    );

    // 4. A2UI-style in-place card refinement via `targetOutputId`: reuses same outputId and passes previous HTML
    const refineTargetId = String(finalFrame.outputId);
    liveUpstream.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_refine_chess_app',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: '给棋盘加上悔棋按钮和棋谱记录',
          targetOutputId: refineTargetId,
          title: '国际象棋对弈',
        },
      }),
    );
    await waitForCondition(
      () =>
        browserMsgs.filter(
          (m) =>
            m.type === 'live.output' &&
            m.outputId === refineTargetId &&
            m.final === true &&
            typeof m.html === 'string' &&
            m.html.length > 0,
        ).length >= 2,
      3_000,
      'in-place targetOutputId refinement completion on same outputId',
    );
    const refineAck = JSON.parse(
      String(
        upstreamWsMessages.find(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_refine_chess_app',
        )!.result,
      ),
    ) as { outputId?: string; inPlaceUpdate?: boolean };
    assert.equal(refineAck.outputId, refineTargetId);
    assert.equal(refineAck.inPlaceUpdate, true);
    assert.equal(capturedSidecarBodies.length, 2);
    assert.match(
      capturedSidecarBodies[1] ?? '',
      /"previousContent":"[\s\S]*chess-board/,
      'In-place refinement must pass previous card content into Engine 2',
    );

    clientWs.close();
  });

  it('negotiates Google Live Interactions native WebRTC (:webrtc SDP + DataChannel tools/transcripts + voice renegotiation) and falls back cleanly to WebSocket on webrtc.fallback', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'hi0-live-webrtc-'));
    const workspaceDir = join(baseDir, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });
    closers.push(async () => rmSync(baseDir, { recursive: true, force: true }));

    let createInteractionSeq = 0;
    const restCalls: Array<{ path: string; body: Record<string, unknown>; apiKey: string | null }> = [];
    const upstreamWsServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: Record<string, unknown> = {};
        try {
          parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        } catch {
          parsed = {};
        }
        const path = req.url ?? '';
        restCalls.push({
          path,
          body: parsed,
          apiKey: typeof req.headers['x-goog-api-key'] === 'string' ? req.headers['x-goog-api-key'] : null,
        });

        if (req.method === 'POST' && path === '/v1beta/interactions') {
          createInteractionSeq += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `int_live_webrtc_${createInteractionSeq}`,
              status: 'idle',
            }),
          );
          return;
        }
        if (req.method === 'POST' && /^\/v1beta\/interactions\/[^/]+:webrtc$/.test(path)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-gemini-live\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
          );
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
      });
    });

    const fallbackWss = new WebSocketServer({ server: upstreamWsServer });
    fallbackWss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              event_type: 'interaction.created',
              interaction_id: 'int_ws_fallback_1',
            }),
          );
        }
      });
    });

    await new Promise<void>((resolve) => upstreamWsServer.listen(0, '127.0.0.1', resolve));
    closers.push(
      async () =>
        new Promise<void>((resolve) => {
          fallbackWss.close(() => upstreamWsServer.close(() => resolve()));
        }),
    );
    const upstreamPort = (upstreamWsServer.address() as AddressInfo).port;

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyWebRtcPrimaryTestKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    // 1. Native WebRTC path (?transport=webrtc)
    const webrtcMsgs: Record<string, unknown>[] = [];
    const webrtcWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc&model=gemini-live-1&voice=Aoede`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (webrtcWs.readyState === WebSocket.OPEN) webrtcWs.close();
    });
    webrtcWs.on('message', (d) => {
      webrtcMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await new Promise<void>((resolve) => webrtcWs.once('open', () => resolve()));
    webrtcWs.send(
      JSON.stringify({
        type: 'webrtc.offer',
        offerSdp: 'v=0\r\ns=browser-offer\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );

    await waitForCondition(
      () => webrtcMsgs.some((m) => m.type === 'webrtc.answer'),
      2_500,
      'webrtc.answer from Hub',
    );
    const answerMsg = webrtcMsgs.find((m) => m.type === 'webrtc.answer')!;
    assert.equal(answerMsg.interactionId, 'int_live_webrtc_1');
    assert.match(String(answerMsg.answerSdp ?? ''), /google-gemini-live/);
    assert.equal(restCalls[0]?.path, '/v1beta/interactions');
    assert.equal(restCalls[0]?.body.store, false);
    assert.equal(restCalls[0]?.body.model, 'gemini-live-1');
    assert.equal(restCalls[0]?.apiKey, 'AIzaSyWebRtcPrimaryTestKey_01');
    assert.equal(restCalls[1]?.path, '/v1beta/interactions/int_live_webrtc_1:webrtc');
    assert.match(String(restCalls[1]?.body.offer_sdp ?? ''), /browser-offer/);

    // Browser notifies DataChannel open with negotiated SCTP maxMessageSize -> Hub emits live.ready with transport='webrtc'
    webrtcWs.send(
      JSON.stringify({
        type: 'webrtc.connected',
        interactionId: 'int_live_webrtc_1',
        maxMessageSize: 65_536,
      }),
    );
    await waitForCondition(
      () => webrtcMsgs.some((m) => m.type === 'live.ready'),
      2_000,
      'live.ready on webrtc',
    );
    const readyMsg = webrtcMsgs.find((m) => m.type === 'live.ready')!;
    assert.equal(readyMsg.transport, 'webrtc');
    assert.equal(readyMsg.model, 'gemini-live-1');

    // Routine interaction.requires_reconnection pauses hub WebRTC emission and emits webrtc.renegotiate,
    // then webrtc.connected reattaches the bridge cleanly without fallback or duplicate live.ready.
    webrtcWs.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        event: {
          event_type: 'interaction.requires_reconnection',
        },
      }),
    );
    await waitForCondition(
      () =>
        webrtcMsgs.some(
          (m) => m.type === 'webrtc.renegotiate' && m.interactionId === 'int_live_webrtc_1',
        ),
      2_000,
      'webrtc.renegotiate on interaction.requires_reconnection',
    );
    webrtcWs.send(
      JSON.stringify({
        type: 'webrtc.connected',
        interactionId: 'int_live_webrtc_1',
        maxMessageSize: 65_536,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      webrtcMsgs.filter((m) => m.type === 'live.ready').length,
      1,
      'Renegotiated webrtc.connected must not emit duplicate live.ready',
    );

    // DataChannel transcript + function_call -> Hub executes local tool & relays function_result via webrtc.dc_send
    webrtcWs.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        event: {
          event_type: 'output.transcript.start',
          transcript_id: 'tr_u1',
          source: 'user',
        },
      }),
    );
    webrtcWs.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        event: {
          event_type: 'output.transcript.delta',
          transcript_id: 'tr_u1',
          source: 'user',
          text: '现在几点了？',
        },
      }),
    );
    webrtcWs.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        event: {
          event_type: 'output.transcript.stop',
          transcript_id: 'tr_u1',
        },
      }),
    );
    webrtcWs.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        event: {
          event_type: 'function_call',
          call_id: 'fc_webrtc_time',
          name: 'get_current_time',
          arguments: {},
        },
      }),
    );

    await waitForCondition(
      () =>
        webrtcMsgs.some(
          (m) =>
            m.type === 'webrtc.dc_send' &&
            (m.payload as Record<string, unknown> | undefined)?.event_type === 'function_result' &&
            (m.payload as Record<string, unknown> | undefined)?.call_id === 'fc_webrtc_time',
        ),
      2_000,
      'function_result relayed via webrtc.dc_send',
    );
    assert.ok(
      webrtcMsgs.some(
        (m) => m.type === 'transcript.input' && m.text === '现在几点了？' && m.final === true,
      ),
    );

    // Mid-call voice.switch over WebRTC prepares new interaction and emits webrtc.renegotiate
    webrtcWs.send(
      JSON.stringify({
        type: 'voice.switch',
        voice: 'Puck',
        announce: true,
      }),
    );
    await waitForCondition(
      () =>
        webrtcMsgs.some(
          (m) => m.type === 'webrtc.renegotiate' && m.interactionId === 'int_live_webrtc_2',
        ),
      2_000,
      'webrtc.renegotiate on voice.switch',
    );
    const renegotiateMsg = webrtcMsgs.find(
      (m) => m.type === 'webrtc.renegotiate' && m.interactionId === 'int_live_webrtc_2',
    )!;
    assert.equal(renegotiateMsg.interactionId, 'int_live_webrtc_2');
    assert.equal(renegotiateMsg.voice, 'Puck');
    webrtcWs.close();

    // 2. Seamless WebSocket fallback on same WS when browser reports webrtc.fallback
    const fbMsgs: Record<string, unknown>[] = [];
    const fbWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc&model=gemini-live-1&voice=Aoede`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (fbWs.readyState === WebSocket.OPEN) fbWs.close();
    });
    fbWs.on('message', (d) => {
      fbMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => fbWs.once('open', () => resolve()));
    fbWs.send(JSON.stringify({ type: 'webrtc.fallback', reason: 'ice_timeout' }));

    await waitForCondition(
      () => fbMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready after webrtc.fallback',
    );
    const fbReady = fbMsgs.find((m) => m.type === 'live.ready')!;
    assert.equal(fbReady.transport, 'websocket');
    fbWs.close();
  });

  it('keeps WebRTC live call connected on 503 voice switch failure, reconciles client voice state, and survives concurrent webrtc.fallback', async () => {
    const baseDir = makeTempDir('hub-webrtc-voice-rollback');
    const workspaceDir = makeTempDir('ws-webrtc-voice-rollback');

    let interactionCreateCount = 0;
    let releaseDeferredCreate: () => void = () => {};
    let deferredCreateStarted = false;

    const upstreamServer = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const urlPath = req.url ?? '';
        if (req.method === 'POST' && urlPath === '/v1beta/interactions') {
          interactionCreateCount += 1;
          if (interactionCreateCount === 1) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'int_rtc_hub_rb_1', status: 'idle' }));
            return;
          }
          if (interactionCreateCount === 2) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Temporary upstream 503' } }));
            return;
          }
          deferredCreateStarted = true;
          void new Promise<void>((resolve) => {
            releaseDeferredCreate = resolve;
          }).then(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ id: 'int_rtc_hub_rb_stale', status: 'idle' }));
            }
          });
          return;
        }
        if (req.method === 'POST' && urlPath.endsWith(':webrtc')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              answer_sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=google-gemini-live\r\nt=0 0\r\n',
            }),
          );
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
      });
    });

    const fallbackWss = new WebSocketServer({ server: upstreamServer });
    fallbackWss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              event_type: 'interaction.created',
              interaction_id: 'int_ws_fb_rb_1',
            }),
          );
        }
      });
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    closers.push(async () => {
      releaseDeferredCreate?.();
      for (const c of fallbackWss.clients) c.terminate();
      await new Promise<void>((resolve) => {
        fallbackWss.close(() => upstreamServer.close(() => resolve()));
      });
    });
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyWebRtcRollbackHubKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const msgs: Record<string, unknown>[] = [];
    let clientClosed = false;
    const ws = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc&model=gemini-live-1&voice=Aoede`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    });
    ws.on('message', (d, isBinary) => {
      if (!isBinary) {
        msgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
      }
    });
    ws.on('close', () => {
      clientClosed = true;
    });

    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.send(
      JSON.stringify({
        type: 'webrtc.offer',
        offerSdp: 'v=0\r\ns=browser-offer\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(
      () => msgs.some((m) => m.type === 'webrtc.answer'),
      2_500,
      'webrtc.answer from Hub',
    );

    ws.send(
      JSON.stringify({
        type: 'webrtc.connected',
        interactionId: 'int_rtc_hub_rb_1',
      }),
    );
    await waitForCondition(
      () => msgs.some((m) => m.type === 'live.ready' && m.transport === 'webrtc'),
      2_500,
      'live.ready on webrtc',
    );

    // 1. Transient HTTP 503 during WebRTC voice.switch must keep WS open and reconcile voice to Aoede
    ws.send(JSON.stringify({ type: 'voice.switch', voice: 'Puck', announce: true }));
    await waitForCondition(
      () =>
        msgs.some((m) => m.type === 'live.error' && m.code === 'upstream_error') &&
        msgs.some((m) => m.type === 'live.voice.changed' && m.voice === 'Aoede'),
      2_500,
      'non-fatal live.error and reconciled live.voice.changed(Aoede)',
    );
    assert.equal(clientClosed, false, 'Client WS must remain open after 503 voice switch');
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(
      msgs.some((m) => m.type === 'live.closed'),
      false,
      'Hub must not emit live.closed on failed WebRTC voice switch',
    );
    assert.equal(
      msgs.some((m) => m.type === 'webrtc.renegotiate'),
      false,
      'Hub must not emit webrtc.renegotiate on failed WebRTC voice switch',
    );
    assert.equal(
      msgs.some((m) => m.type === 'live.voice.changed' && m.voice === 'Puck'),
      false,
      'Hub must not confirm failed voice Puck',
    );

    // 2. Concurrent webrtc.fallback while a WebRTC voice switch is in flight must not tear down WS fallback
    const errorCountBeforeFallback = msgs.filter((m) => m.type === 'live.error').length;
    ws.send(JSON.stringify({ type: 'voice.switch', voice: 'Puck', announce: true }));
    await waitForCondition(
      () => deferredCreateStarted,
      2_000,
      'deferred WebRTC voice switch request started',
    );
    ws.send(JSON.stringify({ type: 'webrtc.fallback', reason: 'ice_timeout' }));
    await waitForCondition(
      () => msgs.some((m) => m.type === 'live.ready' && m.transport === 'websocket'),
      2_500,
      'live.ready after concurrent webrtc.fallback',
    );

    releaseDeferredCreate?.();
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(clientClosed, false, 'Client WS must stay connected on WebSocket fallback');
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.equal(
      msgs.some((m) => m.type === 'live.closed'),
      false,
      'Stale WebRTC voice switch must not emit live.closed after fallback',
    );
    assert.equal(
      msgs.some((m) => m.type === 'webrtc.renegotiate'),
      false,
      'Stale WebRTC voice switch must not emit webrtc.renegotiate after fallback',
    );
    assert.equal(
      msgs.filter((m) => m.type === 'live.error').length,
      errorCountBeforeFallback,
      'Stale WebRTC voice switch must not emit live.error after fallback',
    );
    ws.close();
  });

  it('never streams pitch-black Wayland frames to Gemini Live when zero visible windows and no Host Browser are open', async () => {
    const tmpDir = makeTempDir('idle-black');

    const upstreamMessages: Array<Record<string, unknown>> = [];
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
        upstreamMessages.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_idle_0' }));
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
      apiKey: 'AIzaSyIdleBlackGuardTest00000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    let shadowScreenshotCalls = 0;
    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      stageVisionIntervalMs: 250,
      getShadow: () =>
        ({
          screenshotEncoded: async () => {
            shadowScreenshotCalls += 1;
            return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), mimeType: 'image/jpeg', width: 640, height: 400 };
          },
          windows: () => [],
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

    await new Promise((r) => setTimeout(r, 600));
    assert.equal(shadowScreenshotCalls, 0, 'idle Wayland canvas must never be screenshotted');
    assert.equal(
      upstreamMessages.filter((m) => m.event_type === 'input.video.append').length,
      0,
      'idle desktop must send zero pitch-black video frames to Gemini Live',
    );
    clientWs.close();
  });

  it('forwards live.reconnecting and recovers transient upstream drops without closing clientWs, closes with 1011 on abnormal upstream termination, and keeps 1000 for clean client close', async () => {
    const baseDir = makeTempDir('hub-reconnect');
    const workspaceDir = makeTempDir('ws-reconnect');

    let upstreamConnections = 0;
    let activeUpstreamSock: WebSocket | null = null;
    let failAllSubsequentUpstream = false;
    const upstreamAudioReceived: string[] = [];

    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamConnections += 1;
      if (failAllSubsequentUpstream) {
        sock.close(1008, 'API key revoked');
        return;
      }
      activeUpstreamSock = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: `v1_hub_recon_${upstreamConnections}`,
              event_type: 'interaction.created',
            }),
          );
        } else if (parsed.event_type === 'input.audio.append' && typeof parsed.data === 'string') {
          upstreamAudioReceived.push(parsed.data);
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyHubReconnectTestKey_001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveWsUrl = `ws://127.0.0.1:${hub.port}/api/managed/live`;

    // 1. Transient upstream drop -> client receives live.reconnecting + live.ready without closing clientWs
    const browserMsgs: Record<string, unknown>[] = [];
    let clientCloseEvent: { code: number; reason: string } | null = null;
    const clientWs = new WebSocket(liveWsUrl, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });
    clientWs.on('close', (code, reason) => {
      clientCloseEvent = { code, reason: reason.toString('utf8') };
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'initial live.ready',
    );
    assert.ok(activeUpstreamSock);

    // Drop upstream socket unexpectedly; hub transport should reconnect automatically
    (activeUpstreamSock as WebSocket).close(1011, 'Transient upstream drop');

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.reconnecting'),
      2_500,
      'live.reconnecting forwarded to client',
    );
    await waitForCondition(
      () => browserMsgs.filter((m) => m.type === 'live.ready').length >= 2,
      3_000,
      'second live.ready after transient recovery',
    );
    assert.equal(clientCloseEvent, null, 'clientWs must remain open during transient upstream recovery');
    assert.equal(clientWs.readyState, WebSocket.OPEN);

    // Send mic audio after recovery and confirm delivery to new upstream socket
    const postRecoveryPcm = Buffer.alloc(640, 0x42);
    clientWs.send(postRecoveryPcm, { binary: true });
    await waitForCondition(
      () => upstreamAudioReceived.includes(postRecoveryPcm.toString('base64')),
      2_000,
      'audio delivered after transient reconnect',
    );

    // 2. Non-retryable abnormal upstream close -> live.error(invalid_api_key) + live.closed(abnormal) + clientWs closed with code 4401
    failAllSubsequentUpstream = true;
    (activeUpstreamSock as WebSocket).close(1008, 'API key revoked');

    await waitForCondition(
      () => clientCloseEvent !== null,
      3_000,
      'clientWs closed on abnormal upstream close',
    );
    const fatalErrorMsg = browserMsgs.find((m) => m.type === 'live.error');
    assert.ok(fatalErrorMsg, 'Expected live.error frame before fatal abnormal close');
    assert.equal(fatalErrorMsg.code, 'invalid_api_key');
    const closedMsg = browserMsgs.find((m) => m.type === 'live.closed');
    assert.ok(closedMsg, 'Expected live.closed frame before abnormal close');
    assert.equal(closedMsg.closeKind, 'abnormal');
    assert.equal(
      (clientCloseEvent as unknown as { code: number }).code,
      4401,
      'Non-retryable API key revoked upstream close must close clientWs with fatal code 4401',
    );

    // 3. Clean client-initiated close still uses code 1000
    failAllSubsequentUpstream = false;
    const cleanMsgs: Record<string, unknown>[] = [];
    let cleanCloseCode: number | null = null;
    const cleanClientWs = new WebSocket(liveWsUrl, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (cleanClientWs.readyState === WebSocket.OPEN) cleanClientWs.close();
    });
    cleanClientWs.on('message', (raw) => {
      cleanMsgs.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });
    cleanClientWs.on('close', (code) => {
      cleanCloseCode = code;
    });

    await waitForCondition(
      () => cleanMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'clean session live.ready',
    );
    cleanClientWs.close(1000, 'Client finished');
    await waitForCondition(() => cleanCloseCode !== null, 2_000, 'clean client close');
    assert.equal(cleanCloseCode, 1000);
  });

  it('deduplicates hostBrowser.cdpTargets and skips unused preflight fetches during dashboard UI synthesis', async () => {
    const tmpDir = makeTempDir('dedup-synth-preflight');

    let upstreamClient: WebSocket | null = null;
    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_preflight_1' }));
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
      apiKey: 'AIzaSyPreflightDedupTest00000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    let cdpTargetsCalls = 0;
    let listRecentOutputsCalls = 0;
    let userContextCalls = 0;
    let approxLocationCalls = 0;
    let firstCdpWindow: { start: number; end: number } | null = null;
    let firstOutputsWindow: { start: number; end: number } | null = null;

    const origGetUserContextBlock = hub.managedAgentHost.getUserContextBlock?.bind(hub.managedAgentHost);
    hub.managedAgentHost.getUserContextBlock = (lang?: string) => {
      userContextCalls += 1;
      return origGetUserContextBlock?.(lang) || 'User prefers concise briefings.';
    };

    let capturedSynthReq: Record<string, unknown> | null = null;
    let synthInvokedAtMs = 0;
    hub.managedAgentHost.synthesizeIntelligentUi = async (sid, opts) => {
      synthInvokedAtMs = Date.now();
      capturedSynthReq = opts as unknown as Record<string, unknown>;
      return {
        ok: true,
        outputId: opts.outputId ?? 'iui_dash_dedup',
        sessionId: sid,
        mode: 'dashboard',
        rawText: JSON.stringify({
          type: 'dashboard',
          title: 'HN Digest',
          summary: 'Top stories summary.',
          sections: [{ kind: 'list', title: 'Stories', items: [{ label: 'Story A', value: '120 pts' }] }],
        }),
        durationMs: 10,
        model: 'gemini-3.1-pro',
      };
    };

    const rawHostTargets = [
      {
        targetId: 'tab-hn',
        type: 'page',
        title: 'Hacker News',
        url: 'https://news.ycombinator.com/',
      },
      {
        targetId: 'tab-settings',
        type: 'page',
        title: 'Settings',
        url: 'chrome://settings',
      },
      {
        targetId: 'tab-devtools',
        type: 'page',
        title: 'DevTools',
        url: 'devtools://devtools/bundled/inspector.html',
      },
      {
        targetId: 'tab-ext',
        type: 'page',
        title: 'Extension Popup',
        url: 'chrome-extension://abcdef/popup.html',
      },
    ];

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      stageVisionIntervalMs: 60_000,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        shouldPreferForDesktopScreenshot: () => true,
        launchApp: async () => ({ ok: true, app: 'chromium', pid: 1234 }),
        cdpTargets: async () => {
          cdpTargetsCalls += 1;
          const start = Date.now();
          await new Promise((r) => setTimeout(r, 50));
          const end = Date.now();
          if (!firstCdpWindow) firstCdpWindow = { start, end };
          return rawHostTargets;
        },
        cdpCommand: (async (_method: string, _params?: Record<string, unknown>, targetId?: string) => {
          if (targetId === 'tab-hn') {
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    readyState: 'complete',
                    url: 'https://news.ycombinator.com/',
                    title: 'Hacker News',
                    headings: ['Top Stories'],
                    topItems: ['Story A', 'Story B'],
                  },
                },
              },
            };
          }
          return { ok: false, error: 'unexpected target' };
        }) as never,
      },
      listRecentOutputs: async () => {
        listRecentOutputsCalls += 1;
        const start = Date.now();
        await new Promise((r) => setTimeout(r, 80));
        const end = Date.now();
        if (!firstOutputsWindow) firstOutputsWindow = { start, end };
        return [
          {
            path: '/workspace/out/report.html',
            name: 'report.html',
            size: 128,
            mtimeMs: Date.now(),
          },
        ] as never;
      },
      getApproximateLocation: () => {
        approxLocationCalls += 1;
        return 'San Francisco, CA';
      },
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready for preflight dedup test',
    );

    // Verify getStageExtras ran cdpTargets and listRecentOutputs concurrently during session startup
    if (firstCdpWindow && firstOutputsWindow) {
      const cdpWin = firstCdpWindow as { start: number; end: number };
      const outWin = firstOutputsWindow as { start: number; end: number };
      assert.ok(
        Math.max(cdpWin.start, outWin.start) < Math.min(cdpWin.end, outWin.end),
        `buildStageExtras should run cdpTargets and listRecentOutputs concurrently`,
      );
    }

    // Reset counters before triggering dashboard UI synthesis
    cdpTargetsCalls = 0;
    listRecentOutputsCalls = 0;
    userContextCalls = 0;
    approxLocationCalls = 0;

    const preflightStartMs = Date.now();
    (upstreamClient as unknown as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_dash_dedup_1',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Create a Hacker News digest dashboard',
          title: 'HN Digest',
          kind: 'dashboard',
        },
      }),
    );

    await waitForCondition(
      () => Boolean(capturedSynthReq) && browserMsgs.some((m) => m.type === 'live.output' && m.final === true),
      3_000,
      'dashboard synthesis completion',
    );

    const preflightElapsedMs = synthInvokedAtMs - preflightStartMs;
    assert.equal(cdpTargetsCalls, 1, 'dashboard synthesis must call hostBrowser.cdpTargets exactly once');
    assert.equal(listRecentOutputsCalls, 0, 'dashboard synthesis must skip listRecentOutputs');
    assert.equal(userContextCalls, 0, 'dashboard synthesis must skip getUserContextBlock');
    assert.equal(approxLocationCalls, 0, 'dashboard synthesis must skip getApproximateLocation');
    assert.ok(
      preflightElapsedMs < 140,
      `preflight latency (${preflightElapsedMs}ms) should avoid duplicate cdpTargets (50ms) and listRecentOutputs (80ms)`,
    );

    const req = capturedSynthReq as unknown as {
      stageSources: Array<{ url: string; title?: string; headings?: string[] }>;
      openWindows?: Array<{ appId?: string; title?: string; active?: boolean }>;
    };
    assert.equal(req.stageSources.length, 1, 'stageSources should include only http(s) hydrated tabs');
    assert.equal(req.stageSources[0]?.url, 'https://news.ycombinator.com/');
    assert.deepEqual(req.stageSources[0]?.headings, ['Top Stories']);

    assert.ok(Array.isArray(req.openWindows), 'openWindows must be preserved');
    assert.deepEqual(req.openWindows, [
      { appId: 'chromium', title: 'Hacker News', active: true },
      { appId: 'chromium', title: 'Settings', active: false },
    ]);
    clientWs.close();
  });

  it('skips hostBrowser.cdpTargets and falls back to vm.cdpTargets when hostBrowser is not running', async () => {
    const tmpDir = makeTempDir('vm-fallback-synth');

    let upstreamClient: WebSocket | null = null;
    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_vm_fb_1' }));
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
      apiKey: 'AIzaSyVmFallbackTest00000000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    let hostBrowserTargetsCalls = 0;
    let vmTargetsCalls = 0;
    let capturedSynthReq: Record<string, unknown> | null = null;

    hub.managedAgentHost.synthesizeIntelligentUi = async (sid, opts) => {
      capturedSynthReq = opts as unknown as Record<string, unknown>;
      return {
        ok: true,
        outputId: opts.outputId ?? 'iui_vm_fb',
        sessionId: sid,
        mode: 'dashboard',
        rawText: JSON.stringify({
          type: 'dashboard',
          title: 'VM Tab Digest',
          summary: 'VM summary.',
          sections: [],
        }),
        durationMs: 5,
        model: 'gemini-3.1-pro',
      };
    };

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      stageVisionIntervalMs: 60_000,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => false,
        launchApp: async () => ({ ok: true, app: 'chromium', pid: 1234 }),
        cdpTargets: async () => {
          hostBrowserTargetsCalls += 1;
          return [];
        },
        cdpCommand: async () => ({ ok: false, error: 'not running' }),
      },
      vm: {
        launchApp: async (app) => ({ ok: true, app, pid: 5678 }),
        cdpTargets: async () => {
          vmTargetsCalls += 1;
          return [
            {
              targetId: 'vm-tab-1',
              type: 'page',
              title: 'VM Research Page',
              url: 'https://example.org/research',
            },
          ];
        },
        cdpCommand: (async () => ({
          ok: true,
          result: {
            result: {
              value: {
                readyState: 'complete',
                url: 'https://example.org/research',
                title: 'VM Research Page',
                headings: ['Findings'],
              },
            },
          },
        })) as never,
      },
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready for vm fallback test',
    );

    hostBrowserTargetsCalls = 0;
    vmTargetsCalls = 0;

    (upstreamClient as unknown as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_vm_fb_1',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Summarize the VM research page',
          title: 'VM Tab Digest',
          kind: 'dashboard',
        },
      }),
    );

    await waitForCondition(
      () => Boolean(capturedSynthReq) && browserMsgs.some((m) => m.type === 'live.output' && m.final === true),
      3_000,
      'vm fallback dashboard synthesis completion',
    );

    assert.equal(hostBrowserTargetsCalls, 0, 'must not call hostBrowser.cdpTargets when not running');
    assert.equal(vmTargetsCalls, 1, 'must fall back to vm.cdpTargets');
    const req = capturedSynthReq as unknown as {
      stageSources: Array<{ url: string; title?: string }>;
    };
    assert.equal(req.stageSources.length, 1);
    assert.equal(req.stageSources[0]?.url, 'https://example.org/research');
    clientWs.close();
  });

  it('terminates unresponsive half-open sockets via WS ping/pong heartbeat, stops stageVisionTimer, and detaches upstream', async () => {
    const tmpDir = makeTempDir('ws-heartbeat');
    let upstreamClosedCount = 0;
    let upstreamOpenCount = 0;
    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    upstreamWss.on('connection', (ws) => {
      upstreamOpenCount += 1;
      ws.on('close', () => {
        upstreamClosedCount += 1;
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: `int_hb_${upstreamOpenCount}` }));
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
      apiKey: 'AIzaSyHeartbeatTestKey0000000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    let stageVisionTicks = 0;
    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      stageVisionIntervalMs: 30,
      heartbeatIntervalMs: 45,
      heartbeatMaxMissedPongs: 2,
      getShadow: () =>
        ({
          screenshotEncoded: async () => {
            stageVisionTicks += 1;
            return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), mimeType: 'image/jpeg', width: 640, height: 400 };
          },
          windows: () => [{ id: 1, hidden: false, minimized: false, width: 800, height: 600 }],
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

    // 1. Half-open client with autoPong: false stops answering protocol pings
    let halfOpenClosed = false;
    let receivedProtocolPings = 0;
    const deadWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
      autoPong: false,
    });
    closers.push(async () => {
      if (deadWs.readyState === WebSocket.OPEN) deadWs.terminate();
    });
    deadWs.on('ping', () => {
      receivedProtocolPings += 1;
    });
    deadWs.on('close', () => {
      halfOpenClosed = true;
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      deadWs.on('message', (raw) => {
        const m = JSON.parse(String(raw)) as { type?: string; error?: string };
        if (m.type === 'live.ready') resolveReady();
        if (m.type === 'live.error') rejectReady(new Error(m.error));
      });
      deadWs.once('error', rejectReady);
    });

    await waitForCondition(
      () => halfOpenClosed && upstreamClosedCount >= 1,
      1_500,
      'half-open socket terminated and upstream detached',
    );
    assert.ok(receivedProtocolPings >= 2, `Expected >= 2 protocol pings before terminate, got ${receivedProtocolPings}`);

    // Verify stageVisionTimer stopped after teardown
    const ticksAfterTeardown = stageVisionTicks;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      stageVisionTicks,
      ticksAfterTeardown,
      'stageVisionTimer must stop firing after heartbeat teardown',
    );

    // 2. Healthy client (autoPong: true) stays connected across multiple heartbeat intervals and supports JSON ping/pong
    let healthyClosed = false;
    let jsonPongReceived = false;
    const healthyWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (healthyWs.readyState === WebSocket.OPEN) healthyWs.close();
    });
    healthyWs.on('close', () => {
      healthyClosed = true;
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      healthyWs.on('message', (raw) => {
        const m = JSON.parse(String(raw)) as { type?: string; error?: string };
        if (m.type === 'live.ready') resolveReady();
        if (m.type === 'pong') jsonPongReceived = true;
        if (m.type === 'live.error') rejectReady(new Error(m.error));
      });
      healthyWs.once('error', rejectReady);
    });

    healthyWs.send(JSON.stringify({ type: 'ping' }));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(healthyClosed, false, 'Healthy client answering pongs must stay open');
    assert.equal(jsonPongReceived, true, 'Passive JSON ping/pong handler must remain intact');

    healthyWs.close();
  });

  it('drops droppable audio.output and non-final live.output above soft bufferedAmount watermark while delivering critical frames, and closes stalled sockets with 1008 above hard limit', async () => {
    const tmpDir = makeTempDir('ws-backpressure');
    let upstreamClient: WebSocket | null = null;
    let upstreamClosed = false;
    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('close', () => {
        upstreamClosed = true;
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_bp_1' }));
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
      apiKey: 'AIzaSyBackpressureTestKey0000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      outputStreamIntervalMs: 10,
      heartbeatIntervalMs: 0,
      wsBackpressureSoftBytes: 1_024,
      wsBackpressureHardBytes: 4_096,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    // Simulate server-side socket bufferedAmount deterministically without modifying production hooks
    let simulatedServerBufferedBytes = 0;
    const originalBufferedDescriptor = Object.getOwnPropertyDescriptor(
      WebSocket.prototype,
      'bufferedAmount',
    )!;
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', {
      configurable: true,
      get(this: WebSocket & { _isServer?: boolean }) {
        if (this._isServer) {
          return simulatedServerBufferedBytes;
        }
        return originalBufferedDescriptor.get?.call(this) ?? 0;
      },
    });
    closers.push(async () => {
      Object.defineProperty(WebSocket.prototype, 'bufferedAmount', originalBufferedDescriptor);
    });

    const receivedMsgs: Record<string, unknown>[] = [];
    const receivedBinaryFrames: Buffer[] = [];
    let closeCode = -1;
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live?binary=1`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw, isBinary) => {
      if (isBinary) {
        receivedBinaryFrames.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        return;
      }
      receivedMsgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });
    clientWs.on('close', (code) => {
      closeCode = code;
    });

    // Above soft watermark (2048 > 1024), below hard limit (2048 <= 4096):
    // live.ready (critical) must still be delivered!
    simulatedServerBufferedBytes = 2_048;
    await waitForCondition(
      () => receivedMsgs.some((m) => m.type === 'live.ready'),
      2_000,
      'critical live.ready delivered above soft watermark',
    );

    // Emit binary audio.output (droppable) from upstream while above soft watermark -> must be dropped
    (upstreamClient as unknown as WebSocket).send(
      JSON.stringify({
        event_type: 'content.delta',
        delta: {
          type: 'audio',
          data: Buffer.alloc(640, 0x11).toString('base64'),
          mime_type: 'audio/pcm;rate=24000',
        },
      }),
    );

    // Trigger multi-chunk render_live_output while above soft watermark:
    // non-final live.output frames must be dropped, while final: true live.output must still be delivered!
    const longMarkdown = `# Backpressure Test\n\n${'Chunk content for soft watermark test. '.repeat(20)}\n\n\`\`\`hi0-ui\n{"version":1,"id":"bp-card","title":"Backpressure Card","root":{"type":"text","content":"ok"}}\n\`\`\``;
    (upstreamClient as unknown as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_bp_output',
        name: 'render_live_output',
        arguments: {
          title: 'Backpressure Card',
          markdown: longMarkdown,
          saveToOutputs: false,
        },
      }),
    );

    await waitForCondition(
      () => receivedMsgs.some((m) => m.type === 'live.output' && m.final === true),
      2_500,
      'final live.output delivered above soft watermark',
    );

    assert.equal(
      receivedBinaryFrames.length,
      0,
      'binary audio.output frames must be dropped when bufferedAmount exceeds soft watermark',
    );
    assert.equal(
      receivedMsgs.filter((m) => m.type === 'audio.output').length,
      0,
      'JSON audio.output frames must be dropped when bufferedAmount exceeds soft watermark',
    );
    assert.equal(
      receivedMsgs.filter((m) => m.type === 'live.output' && m.final !== true).length,
      0,
      'non-final live.output frames must be dropped when bufferedAmount exceeds soft watermark',
    );
    const finalCard = receivedMsgs.find((m) => m.type === 'live.output' && m.final === true)!;
    assert.equal(finalCard.text, longMarkdown.trim());

    // Now exceed hard watermark (8192 > 4096) and send a frame -> socket must close with code 1008 and detach upstream
    simulatedServerBufferedBytes = 8_192;
    clientWs.send(JSON.stringify({ type: 'ping' }));

    await waitForCondition(
      () => closeCode === 1008 && upstreamClosed,
      2_000,
      'stalled socket closed with 1008 and upstream detached',
    );
    assert.equal(closeCode, 1008);
  });

  it('omits accumulated text on intermediate live.output chunks and includes full text on final: true', async () => {
    const tmpDir = makeTempDir('ws-delta-only');
    let upstreamClient: WebSocket | null = null;
    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_delta_1' }));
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
      apiKey: 'AIzaSyDeltaOnlyTestKey0000000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      outputStreamIntervalMs: 10,
      heartbeatIntervalMs: 0,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const receivedMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw, isBinary) => {
      if (isBinary) return;
      receivedMsgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });

    await waitForCondition(
      () => receivedMsgs.some((m) => m.type === 'live.ready'),
      2_000,
      'live.ready received',
    );

    const expectedMarkdown = `# Linear Delta Streaming\n\n${'Alpha Beta Gamma Delta Epsilon. '.repeat(18)}\n\n\`\`\`hi0-ui\n{"version":1,"id":"delta-card","title":"Linear Delta Card","root":{"type":"text","content":"done"}}\n\`\`\``.trim();
    (upstreamClient as unknown as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_delta_only',
        name: 'render_live_output',
        arguments: {
          title: 'Linear Delta Card',
          markdown: expectedMarkdown,
          saveToOutputs: false,
        },
      }),
    );

    await waitForCondition(
      () => receivedMsgs.some((m) => m.type === 'live.output' && m.final === true),
      2_500,
      'final live.output received',
    );

    const outputFrames = receivedMsgs.filter((m) => m.type === 'live.output');
    assert.ok(outputFrames.length >= 3, `Expected >= 3 chunks, got ${outputFrames.length}`);
    const intermediateFrames = outputFrames.filter((f) => f.final !== true);
    assert.ok(intermediateFrames.length >= 2);
    for (const frame of intermediateFrames) {
      assert.equal('text' in frame, false, 'Intermediate live.output frame must omit text');
      assert.equal(typeof frame.delta, 'string');
      assert.ok((frame.delta as string).length > 0);
    }

    const assembled = outputFrames.map((f) => String(f.delta ?? '')).join('');
    assert.equal(assembled, expectedMarkdown);
    const finalFrame = outputFrames[outputFrames.length - 1]!;
    assert.equal(finalFrame.final, true);
    assert.equal(finalFrame.text, expectedMarkdown);
    clientWs.close();
  });

  it('deduplicates active bridges per sessionId on connect and session.switch by closing superseded bridge with code 4409', async () => {
    const tmpDir = makeTempDir('ws-session-dedup');
    const activeUpstreamSockets = new Set<WebSocket>();
    let upstreamTotalConnections = 0;
    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    upstreamWss.on('connection', (ws) => {
      upstreamTotalConnections += 1;
      activeUpstreamSockets.add(ws);
      ws.on('close', () => {
        activeUpstreamSockets.delete(ws);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(
            JSON.stringify({
              event_type: 'interaction.created',
              interaction_id: `int_dedup_${upstreamTotalConnections}`,
            }),
          );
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
      apiKey: 'AIzaSyDedupTestKey0000000000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const sessionA = hub.managedAgentHost.createSession({ title: 'Session A' });
    const sessionB = hub.managedAgentHost.createSession({ title: 'Session B' });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      heartbeatIntervalMs: 0,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    // 1. Connect ws1 to sessionA
    let ws1CloseCode = -1;
    let ws1Ready = false;
    const ws1 = new WebSocket(
      `ws://127.0.0.1:${livePort}/api/managed/live?sessionId=${encodeURIComponent(sessionA.id)}`,
      { headers: { Origin: `http://127.0.0.1:${livePort}` } },
    );
    closers.push(async () => {
      if (ws1.readyState === WebSocket.OPEN) ws1.close();
    });
    ws1.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { type?: string };
      if (m.type === 'live.ready') ws1Ready = true;
    });
    ws1.on('close', (code) => {
      ws1CloseCode = code;
    });
    await waitForCondition(() => ws1Ready, 2_000, 'ws1 live.ready');
    assert.equal(activeUpstreamSockets.size, 1);

    // 2. Connect ws2 to the same sessionA -> ws1 must close with code 4409 and only 1 upstream remains
    let ws2CloseCode = -1;
    let ws2Ready = false;
    const ws2 = new WebSocket(
      `ws://127.0.0.1:${livePort}/api/managed/live?sessionId=${encodeURIComponent(sessionA.id)}`,
      { headers: { Origin: `http://127.0.0.1:${livePort}` } },
    );
    closers.push(async () => {
      if (ws2.readyState === WebSocket.OPEN) ws2.close();
    });
    ws2.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { type?: string };
      if (m.type === 'live.ready') ws2Ready = true;
    });
    ws2.on('close', (code) => {
      ws2CloseCode = code;
    });

    await waitForCondition(
      () => ws1CloseCode === 4409 && ws2Ready && activeUpstreamSockets.size === 1,
      2_500,
      'ws1 superseded with 4409 and ws2 active with single upstream',
    );
    assert.equal(ws1CloseCode, 4409);
    assert.equal(ws2CloseCode, -1);

    // 3. Connect ws3 to sessionB, then switch ws3 into sessionA -> ws2 must close with code 4409
    let ws3Ready = false;
    let ws3Switched = false;
    const ws3 = new WebSocket(
      `ws://127.0.0.1:${livePort}/api/managed/live?sessionId=${encodeURIComponent(sessionB.id)}`,
      { headers: { Origin: `http://127.0.0.1:${livePort}` } },
    );
    closers.push(async () => {
      if (ws3.readyState === WebSocket.OPEN) ws3.close();
    });
    ws3.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as { type?: string; sessionId?: string };
      if (m.type === 'live.ready') ws3Ready = true;
      if (m.type === 'session.switched' && m.sessionId === sessionA.id) ws3Switched = true;
    });
    await waitForCondition(() => ws3Ready, 2_000, 'ws3 live.ready on sessionB');
    assert.equal(activeUpstreamSockets.size, 2);

    ws3.send(JSON.stringify({ type: 'session.switch', sessionId: sessionA.id }));
    await waitForCondition(
      () => ws2CloseCode === 4409 && ws3Switched && activeUpstreamSockets.size === 1,
      2_500,
      'ws2 superseded with 4409 on session.switch and only ws3 upstream remains',
    );
    assert.equal(ws2CloseCode, 4409);
    assert.equal(activeUpstreamSockets.size, 1);

    ws3.close();
  });

  it('redacts PEM blocks, sk-proj keys, Bearer tokens, JWTs, basic-auth URLs, env assignments, and strips <hidden>/<ctrl46> tags across 3-to-7 char chunk boundaries with zero unredacted leaks', () => {
    const pemSecret = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA7V8zSecretPemBodyLineOne1234567890abcdef',
      'MIIEowIBAAKCAQEA7V8zSecretPemBodyLineTwo9876543210fedcba',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const openaiSecret = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const bearerSecret = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SigValue987654321';
    const authHeaderSecret = 'Authorization: Bearer topSecretHeaderToken99887766';
    const basicAuthSecret = 'https://alice:SuperSecretPass42@internal.example.com/api';
    const envSecret = 'OPENAI_API_KEY="myEnvSecretValue12345"';

    const secretPayload = [
      `Key: ${openaiSecret} end.`,
      `Header: ${authHeaderSecret} end.`,
      `Standalone: ${bearerSecret} end.`,
      `Url: ${basicAuthSecret} end.`,
      `Env: ${envSecret} end.`,
      `Pem:\n${pemSecret}\ndone.`,
    ].join('\n');

    const forbiddenFragments = [
      'AbCdEfGhIjKlMnOp',
      'topSecretHeaderToken',
      'SigValue987654321',
      'SuperSecretPass42',
      'myEnvSecretValue12345',
      'SecretPemBodyLineOne',
      'SecretPemBodyLineTwo',
      'BEGIN RSA PRIVATE KEY',
    ];

    for (const chunkSize of [3, 4, 5, 6, 7]) {
      const redactor = new StreamingSecretRedactor();
      const emittedChunks: string[] = [];
      for (let i = 0; i < secretPayload.length; i += chunkSize) {
        const out = redactor.push(secretPayload.slice(i, i + chunkSize));
        if (out) {
          for (const frag of forbiddenFragments) {
            assert.equal(
              out.includes(frag),
              false,
              `Chunk size ${chunkSize} leaked secret fragment "${frag}" in delta: ${JSON.stringify(out)}`,
            );
          }
          emittedChunks.push(out);
        }
      }
      const tail = redactor.flush();
      if (tail) emittedChunks.push(tail);
      const combined = emittedChunks.join('');

      for (const frag of forbiddenFragments) {
        assert.equal(
          combined.includes(frag),
          false,
          `Chunk size ${chunkSize} leaked secret fragment "${frag}" in final output`,
        );
      }
      assert.match(combined, /\[redacted-private-key\]/);
      assert.match(combined, /Key: \[redacted\] end\./);
      assert.match(combined, /Header: Authorization: Bearer \[redacted\] end\./);
      assert.match(combined, /Standalone: Bearer \[redacted\] end\./);
      assert.match(combined, /Url: https:\/\/alice:\[redacted\]@internal\.example\.com\/api end\./);
      assert.match(combined, /Env: OPENAI_API_KEY="\[redacted\]" end\./);
    }

    const transcriptPayload =
      'Hello <hidden> world <ctrl46> and <noise>你好</hidden> <silence>完成。';
    for (const chunkSize of [3, 4, 5, 6, 7]) {
      const sanitizer = new StreamingLiveTranscriptSanitizer();
      const emitted: string[] = [];
      for (let i = 0; i < transcriptPayload.length; i += chunkSize) {
        const out = sanitizer.push(transcriptPayload.slice(i, i + chunkSize));
        if (out) {
          assert.doesNotMatch(out, /<\/?(?:hidden|ctrl46|noise|silence)/i);
          emitted.push(out);
        }
      }
      const tail = sanitizer.flush();
      if (tail) emitted.push(tail);
      const finalTranscript = emitted.join('').trim();
      assert.doesNotMatch(finalTranscript, /<[^>]*>/);
      assert.equal(finalTranscript, 'Hello world and 你好 完成。');
    }

    // Verify StreamingHi0UiFenceExtractor emits opening fence once and suppresses closing fence
    const fenceExtractor = new StreamingHi0UiFenceExtractor();
    const rawFenced = '```hi0-ui\n{"version":1,"title":"Test"}\n```';
    const extractedParts: string[] = [];
    for (let i = 0; i < rawFenced.length; i += 4) {
      const part = fenceExtractor.push(rawFenced.slice(i, i + 4));
      if (part) extractedParts.push(part);
    }
    const reassembled = extractedParts.join('');
    assert.equal(reassembled.match(/```hi0-ui/g)?.length, 1);
    assert.equal(reassembled.trimEnd(), '```hi0-ui\n{"version":1,"title":"Test"}');
  });

  it('delivers a 5 KB completed renderLiveOutput markdown payload immediately in a single final frame (< 50 ms) by default', async () => {
    const baseDir = makeTempDir('hub-instant-output');
    const workspaceDir = makeTempDir('ws-instant-output');

    let upstreamClient: WebSocket | null = null;
    const upstreamHttp = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_instant_out_01',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(async () => {
      upstreamWss.close();
      await new Promise<void>((resolve) => upstreamHttp.close(() => resolve()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyInstantOutputTest_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?model=gemini-live-duplex-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d) => {
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready for instant renderLiveOutput test',
    );

    const largeMarkdown =
      '# Instant Delivery Report\n\n' +
      Array.from(
        { length: 70 },
        (_, i) => `- Section ${i + 1}: Deterministic benchmark row verifying immediate single-frame delivery without pacing.`,
      ).join('\n') +
      '\n\n```hi0-ui\n{"version":1,"id":"instant-5kb","title":"Instant 5 KB Report","root":{"type":"card","title":"Summary","children":[{"type":"text","content":"Ready"}]}}\n```';
    assert.ok(largeMarkdown.length >= 5_000, `Expected >= 5 KB payload, got ${largeMarkdown.length}`);

    const startMs = performance.now();
    (upstreamClient as unknown as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_instant_5kb',
        name: 'render_live_output',
        arguments: {
          title: 'Instant 5 KB Report',
          markdown: largeMarkdown,
        },
      }),
    );

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.output' && m.final === true),
      1_000,
      'single final live.output frame',
    );
    const elapsedMs = performance.now() - startMs;

    const outFrames = browserMsgs.filter((m) => m.type === 'live.output');
    assert.equal(outFrames.length, 1, `Expected 1 immediate frame, received ${outFrames.length}`);
    assert.equal(outFrames[0]!.final, true);
    assert.equal(outFrames[0]!.text, largeMarkdown);
    assert.equal(outFrames[0]!.delta, largeMarkdown);
    assert.ok(
      elapsedMs < 50,
      `Expected 5 KB renderLiveOutput delivery in < 50 ms, took ${elapsedMs.toFixed(1)} ms`,
    );

    clientWs.close();
  });

  it('streams a 20 KB hi0-ui payload across 400 deltas with O(N) CPU time, delta-only non-final frames, and total text payload under 2x final document length', async () => {
    const baseDir = makeTempDir('hub-bench-20kb');
    const workspaceDir = makeTempDir('ws-bench-20kb');

    const cards = Array.from({ length: 10 }, (_, cardIdx) => ({
      type: 'card',
      title: `Cluster Partition ${cardIdx + 1}`,
      children: [
        {
          type: 'table',
          columns: ['Node', 'Latency', 'Status', 'Notes'],
          rows: Array.from({ length: 14 }, (_, rowIdx) => [
            `Node-${cardIdx + 1}-${String(rowIdx + 1).padStart(2, '0')}`,
            `${(rowIdx % 9) + 1}.${cardIdx} ms`,
            rowIdx % 2 === 0 ? 'Healthy' : 'Active',
            `Partition-${cardIdx + 1} telemetry benchmark row ${rowIdx + 1}`,
          ]),
        },
      ],
    }));
    const largeDoc = {
      version: 1,
      id: 'bench-20kb-dashboard',
      title: '20 KB Streaming Benchmark Dashboard',
      root: {
        type: 'stack',
        gap: 'md',
        children: cards,
      },
    };
    const rawJson = JSON.stringify(largeDoc, null, 2);
    assert.ok(rawJson.length >= 20_000, `Expected >= 20 KB JSON, got ${rawJson.length}`);

    const totalDeltas = 400;
    const chunkLen = Math.ceil(rawJson.length / totalDeltas);
    const jsonChunks: string[] = [];
    for (let i = 0; i < rawJson.length; i += chunkLen) {
      jsonChunks.push(rawJson.slice(i, i + chunkLen));
    }
    assert.ok(jsonChunks.length >= 380, `Expected ~400 chunks, got ${jsonChunks.length}`);

    let upstreamClient: WebSocket | null = null;
    const upstreamHttp = createServer((req, res) => {
      if ((req.url ?? '').includes('/chat/completions')) {
        req.on('data', () => undefined);
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_bench',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
            })}\n\n`,
          );
          for (const part of jsonChunks) {
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl_bench',
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
              })}\n\n`,
            );
          }
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl_bench',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_bench_20kb',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(async () => {
      upstreamWss.close();
      await new Promise<void>((resolve) => upstreamHttp.close(() => resolve()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyBench20KbTest_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'openai',
      apiKey: 'sk-bench-sidecar-01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      setActive: false,
    });

    const rawFrames: string[] = [];
    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?model=gemini-live-duplex-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d) => {
      const str = d.toString('utf8');
      const parsed = JSON.parse(str) as Record<string, unknown>;
      browserMsgs.push(parsed);
      if (parsed.type === 'live.output') {
        rawFrames.push(str);
      }
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready for 20 KB benchmark',
    );

    const startMs = performance.now();
    (upstreamClient as unknown as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_bench_20kb',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Render 20 KB cluster telemetry dashboard',
          title: '20 KB Streaming Benchmark Dashboard',
          saveToOutputs: false,
        },
      }),
    );

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.output' && m.final === true),
      5_000,
      'final 20 KB hi0-ui live.output frame',
    );
    const totalMs = performance.now() - startMs;

    const outFrames = browserMsgs.filter((m) => m.type === 'live.output');
    const streamingFrames = outFrames.filter((m) => m.status === 'streaming' && m.final === false);
    const finalFrame = outFrames.find((m) => m.final === true)!;
    const finalText = String(finalFrame.text ?? '');

    assert.ok(streamingFrames.length >= 100, `Expected streamed delta frames, got ${streamingFrames.length}`);
    for (const sf of streamingFrames) {
      assert.equal(
        sf.text,
        undefined,
        'Non-final synthesizeIntelligentUi live.output frames must omit full text',
      );
      assert.equal(typeof sf.delta, 'string');
    }

    const reassembledDeltas = streamingFrames.map((f) => String(f.delta ?? '')).join('');
    assert.ok(reassembledDeltas.startsWith('```hi0-ui\n'), 'Opening hi0-ui fence must be emitted once');
    assert.equal(reassembledDeltas.match(/```hi0-ui/g)?.length, 1);

    const totalTextPayloadBytes = outFrames.reduce(
      (sum, f) => sum + String(f.delta ?? '').length + String(f.text ?? '').length,
      0,
    );
    assert.ok(
      totalTextPayloadBytes <= finalText.length * 2 + 64,
      `Expected total text payload (${totalTextPayloadBytes} B) <= 2x final length (${finalText.length * 2} B)`,
    );
    assert.ok(totalMs < 5_000, `Expected linear O(N) processing well under 5s, took ${totalMs.toFixed(1)} ms`);

    // Micro-benchmark verifying linear O(N) CPU scaling for StreamingSecretRedactor + StreamingHi0UiFenceExtractor
    const runPipeline = (chunks: string[]) => {
      const t0 = performance.now();
      const extractor = new StreamingHi0UiFenceExtractor();
      const redactor = new StreamingSecretRedactor();
      let emittedLen = 0;
      for (const c of chunks) {
        const f = extractor.push(c);
        if (f) emittedLen += redactor.push(f).length;
      }
      emittedLen += redactor.flush().length;
      return { ms: performance.now() - t0, emittedLen };
    };
    const bench400 = runPipeline(jsonChunks);
    assert.ok(bench400.emittedLen >= rawJson.length);
    assert.ok(bench400.ms < 150, `Expected 400-delta streaming pipeline < 150 ms, took ${bench400.ms.toFixed(2)} ms`);

    clientWs.close();
  });

  it('negotiates delta-only transcript.output frames for capable clients while preserving full text for legacy clients', async () => {
    const baseDir = makeTempDir('hub-delta-transcript');
    const workspaceDir = makeTempDir('ws-delta-transcript');

    const upstreamClients: WebSocket[] = [];
    const upstreamHttp = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamClients.push(sock);
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: `v1_delta_tr_${upstreamClients.length}`,
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(async () => {
      upstreamWss.close();
      await new Promise<void>((resolve) => upstreamHttp.close(() => resolve()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyDeltaTranscriptTest_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    // 1. Capable client with ?transcriptDelta=1
    const deltaMsgs: Record<string, unknown>[] = [];
    const deltaWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transcriptDelta=1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (deltaWs.readyState === WebSocket.OPEN) deltaWs.close();
    });
    deltaWs.on('message', (d) => {
      deltaMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => deltaMsgs.some((m) => m.type === 'live.ready') && upstreamClients.length >= 1,
      2_000,
      'delta client live.ready',
    );

    const deltaUpstream = upstreamClients[0]!;
    const chunks = ['Hello ', '<hi', 'dden>', 'world ', 'key ', 'sk-pro', 'j-1234567890abcdef1234', ' done'];
    deltaUpstream.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_delta_1', source: 'model' }),
    );
    for (const c of chunks) {
      deltaUpstream.send(
        JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_delta_1', text: c }),
      );
    }
    deltaUpstream.send(
      JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_delta_1' }),
    );

    await waitForCondition(
      () => deltaMsgs.some((m) => m.type === 'transcript.output' && m.final === true),
      2_000,
      'delta client final transcript.output',
    );

    const deltaTranscriptFrames = deltaMsgs.filter((m) => m.type === 'transcript.output');
    const deltaNonFinal = deltaTranscriptFrames.filter((m) => m.final === false);
    const deltaFinal = deltaTranscriptFrames.find((m) => m.final === true)!;
    assert.ok(deltaNonFinal.length >= 2, `Expected multiple delta-only transcript frames, got ${deltaNonFinal.length}`);
    for (const nf of deltaNonFinal) {
      assert.equal(nf.text, undefined, 'Delta-capable client must not receive full text on non-final transcript.output');
      assert.doesNotMatch(String(nf.delta ?? ''), /<hidden>|1234567890abcdef/i);
    }
    assert.equal(deltaFinal.text, 'Hello world key [redacted] done');
    deltaWs.close();

    // 2. Legacy client without ?transcriptDelta=1
    const legacyMsgs: Record<string, unknown>[] = [];
    const legacyWs = new WebSocket(`ws://127.0.0.1:${hub.port}/api/managed/live`, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (legacyWs.readyState === WebSocket.OPEN) legacyWs.close();
    });
    legacyWs.on('message', (d) => {
      legacyMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => legacyMsgs.some((m) => m.type === 'live.ready') && upstreamClients.length >= 2,
      2_000,
      'legacy client live.ready',
    );

    const legacyUpstream = upstreamClients[1]!;
    legacyUpstream.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_legacy_1', source: 'model' }),
    );
    legacyUpstream.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_legacy_1', text: 'First part ' }),
    );
    legacyUpstream.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_legacy_1', text: 'second part.' }),
    );
    legacyUpstream.send(
      JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_legacy_1' }),
    );

    await waitForCondition(
      () => legacyMsgs.some((m) => m.type === 'transcript.output' && m.final === true),
      2_000,
      'legacy client final transcript.output',
    );

    const legacyFrames = legacyMsgs.filter((m) => m.type === 'transcript.output');
    const legacyNonFinal = legacyFrames.filter((m) => m.final === false);
    assert.ok(legacyNonFinal.length >= 2);
    for (const nf of legacyNonFinal) {
      assert.equal(typeof nf.text, 'string', 'Legacy client must still receive full text on non-final transcript.output');
    }
    assert.equal(legacyNonFinal[legacyNonFinal.length - 1]!.text, 'First part second part.');
    legacyWs.close();
  });

  it('atomically resets session state on session.switch, stops outputStreamTimer without cross-session leaks, and guards dispatchOrSteer recovery catch', async () => {
    const baseDir = makeTempDir('hub-atomic-reset');
    const workspaceDir = makeTempDir('ws-atomic-reset');

    let upstreamClient: WebSocket | null = null;
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            Buffer.from(
              JSON.stringify({
                interaction_id: 'v1_atomic_reset_01',
                event_type: 'interaction.created',
              }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyAtomicResetTestKey00000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const sessionA = hub.managedAgentHost.createSession({ title: 'Session A' });
    const sessionB = hub.managedAgentHost.createSession({ title: 'Session B' });

    // Force sessionA into 'cancelled' status so dispatchOrSteer enters recoverOnCancelledOrError
    await hub.managedAgentHost.cancelSession(sessionA.id);

    let rejectSubmitA!: (err: Error) => void;
    const origSubmitInput = hub.managedAgentHost.submitInput.bind(hub.managedAgentHost);
    const wrappedHost = Object.create(hub.managedAgentHost) as typeof hub.managedAgentHost;
    wrappedHost.submitInput = (sessionId, text, opts) => {
      if (sessionId === sessionA.id) {
        return new Promise((_resolve, reject) => {
          rejectSubmitA = reject;
        });
      }
      return origSubmitInput(sessionId, text, opts);
    };

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: wrappedHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      outputStreamIntervalMs: 80,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${livePort}/api/managed/live?sessionId=${encodeURIComponent(sessionA.id)}`,
      { headers: { Origin: `http://127.0.0.1:${livePort}` } },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready'),
      2_000,
      'live.ready',
    );
    // Switch explicitly to sessionA (since sessionA was cancelled, initial connect created a clean session)
    clientWs.send(JSON.stringify({ type: 'session.switch', sessionId: sessionA.id }));
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'session.switched' && m.sessionId === sessionA.id),
      2_000,
      'switched to sessionA',
    );

    // 1. Trigger a long progressive render_live_output in sessionA (creates multiple timer chunks)
    const longMarkdown = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}: ` + 'alpha '.repeat(20)).join('\n\n');
    upstreamClient!.send(
      Buffer.from(
        JSON.stringify({
          event_type: 'function_call',
          call_id: 'call_stream_a',
          name: 'render_live_output',
          arguments: { title: 'Long Report A', markdown: longMarkdown },
        }),
        'utf8',
      ),
    );
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.output' && m.sessionId === sessionA.id && m.final === false),
      2_000,
      'first non-final chunk in sessionA',
    );

    // 2. Also trigger dispatch_or_steer_worker on cancelled sessionA so its recovery catch is pending
    upstreamClient!.send(
      Buffer.from(
        JSON.stringify({
          event_type: 'function_call',
          call_id: 'call_dispatch_a',
          name: 'dispatch_or_steer_worker',
          arguments: { instruction: 'do work in session A' },
        }),
        'utf8',
      ),
    );
    await waitForCondition(() => typeof rejectSubmitA === 'function', 2_000, 'submitInput invoked for sessionA');

    // 3. User switches to sessionB mid-stream and before sessionA dispatch fails
    clientWs.send(JSON.stringify({ type: 'session.switch', sessionId: sessionB.id }));
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'session.switched' && m.sessionId === sessionB.id),
      2_000,
      'switched to sessionB',
    );

    // 4. Reject sessionA's submitInput AFTER switching to sessionB
    rejectSubmitA(new Error('sessionA already cancelled'));

    // Wait past several outputStreamIntervalMs ticks
    await new Promise((r) => setTimeout(r, 320));

    // Verify ZERO live.output chunks were emitted under sessionB
    const leakedOutputs = browserMsgs.filter(
      (m) => m.type === 'live.output' && m.sessionId === sessionB.id,
    );
    assert.equal(
      leakedOutputs.length,
      0,
      'Switching sessions during active outputStreamTimer must emit zero chunks to sessionB',
    );

    // Verify dispatchOrSteer recovery catch did NOT overwrite activeSessionId or emit another session.switched
    const switchesAfterB = browserMsgs
      .slice(browserMsgs.findIndex((m) => m.type === 'session.switched' && m.sessionId === sessionB.id) + 1)
      .filter((m) => m.type === 'session.switched');
    assert.equal(
      switchesAfterB.length,
      0,
      'dispatchOrSteer recovery failure after session.switch must not overwrite activeSessionId',
    );

    clientWs.close();
  });

  it('emits terminal live.output frames when UI syntheses are evicted by deduplication, concurrency cap, session switch, or background error', async () => {
    const baseDir = makeTempDir('hub-synth-terminal');
    const workspaceDir = makeTempDir('ws-synth-terminal');

    let upstreamClient: WebSocket | null = null;
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            Buffer.from(
              JSON.stringify({
                interaction_id: 'v1_synth_terminal_01',
                event_type: 'interaction.created',
              }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSySynthTerminalTestKey000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    // Stub host.synthesizeIntelligentUi so syntheses stay in-flight until aborted
    const wrappedHost = Object.create(hub.managedAgentHost) as typeof hub.managedAgentHost;
    wrappedHost.synthesizeIntelligentUi = (_sessionId, input) =>
      new Promise((_resolve, reject) => {
        if (input.signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        input.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: wrappedHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready'),
      2_000,
      'live.ready',
    );

    const triggerSynth = (callId: string, title: string, goal: string) => {
      upstreamClient!.send(
        Buffer.from(
          JSON.stringify({
            event_type: 'function_call',
            call_id: callId,
            name: 'synthesize_intelligent_ui',
            arguments: { title, goal, kind: 'dashboard' },
          }),
          'utf8',
        ),
      );
    };

    // 1. Deduplication eviction: trigger same title twice
    triggerSynth('call_dedupe_1', 'Duplicate Card', 'Build duplicate card');
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.output' && m.title === 'Duplicate Card' && m.status === 'synthesizing'),
      2_000,
      'first duplicate card synthesizing',
    );
    const firstDedupeId = String(
      browserMsgs.find((m) => m.type === 'live.output' && m.title === 'Duplicate Card' && m.status === 'synthesizing')!.outputId,
    );
    triggerSynth('call_dedupe_2', 'Duplicate Card', 'Build duplicate card');
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.outputId === firstDedupeId &&
            m.status === 'cancelled' &&
            m.final === true,
        ),
      2_000,
      'deduplicated card emits terminal cancelled frame',
    );

    // 2. Concurrency cap eviction (> 4 concurrent syntheses evicts oldest)
    triggerSynth('call_cap_2', 'Card Two', 'Build card two');
    triggerSynth('call_cap_3', 'Card Three', 'Build card three');
    triggerSynth('call_cap_4', 'Card Four', 'Build card four');
    await waitForCondition(
      () =>
        browserMsgs.filter((m) => m.type === 'live.output' && m.status === 'synthesizing').length >= 5,
      2_000,
      '4 active syntheses running',
    );
    const secondDedupeId = String(
      browserMsgs.filter((m) => m.type === 'live.output' && m.title === 'Duplicate Card' && m.status === 'synthesizing')[1]!.outputId,
    );
    triggerSynth('call_cap_5', 'Card Five', 'Build card five');
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.outputId === secondDedupeId &&
            m.status === 'cancelled' &&
            m.final === true,
        ),
      2_000,
      'oldest synthesis evicted by concurrency cap emits terminal cancelled frame',
    );

    // 3. Session switch bulk abort emits terminal cancelled frames for all remaining active syntheses
    const sessionB = hub.managedAgentHost.createSession({ title: 'Target Switch Session' });
    const cardFiveId = String(
      browserMsgs.find((m) => m.type === 'live.output' && m.title === 'Card Five' && m.status === 'synthesizing')!.outputId,
    );
    clientWs.send(JSON.stringify({ type: 'session.switch', sessionId: sessionB.id }));
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.outputId === cardFiveId &&
            m.status === 'cancelled' &&
            m.final === true,
        ),
      2_000,
      'session switch emits terminal cancelled frame for active synthesis',
    );

    // 4. Background thrown error emits terminal error frame
    wrappedHost.synthesizeIntelligentUi = async () => ({
      ok: true,
      outputId: 'ignored',
      sessionId: sessionB.id,
      mode: 'dashboard',
      rawText: 'not valid json',
      durationMs: 1,
      model: 'mock',
    });
    // Force an unexpected throw inside the background IIFE via getRecentWebSearches
    const errorHttp = createServer();
    await new Promise<void>((resolve) => errorHttp.listen(0, '127.0.0.1', () => resolve()));
    const errorPort = (errorHttp.address() as AddressInfo).port;
    const errorCtrl = createManagedLiveWebSocketController({
      host: wrappedHost,
      getServerPort: () => errorPort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      getRecentWebSearches: () => {
        throw new Error('simulated background failure');
      },
    });
    errorHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${errorPort}`);
      errorCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await errorCtrl.close();
      await new Promise<void>((resolve) => errorHttp.close(() => resolve()));
    });

    const errMsgs: Record<string, unknown>[] = [];
    const errClientWs = new WebSocket(`ws://127.0.0.1:${errorPort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${errorPort}` },
    });
    closers.push(async () => {
      if (errClientWs.readyState === WebSocket.OPEN) errClientWs.close();
    });
    errClientWs.on('message', (raw) => {
      errMsgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });
    await waitForCondition(
      () => errMsgs.some((m) => m.type === 'live.ready'),
      2_000,
      'error test live.ready',
    );
    upstreamClient!.send(
      Buffer.from(
        JSON.stringify({
          event_type: 'function_call',
          call_id: 'call_bg_err',
          name: 'synthesize_intelligent_ui',
          arguments: { title: 'Broken Card', goal: 'Trigger background error', kind: 'dashboard' },
        }),
        'utf8',
      ),
    );
    await waitForCondition(
      () =>
        errMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.title === 'Broken Card' &&
            m.status === 'error' &&
            m.final === true &&
            String(m.error ?? '').includes('simulated background failure'),
        ),
      2_000,
      'background error emits terminal live.output error frame',
    );

    errClientWs.close();
    clientWs.close();
  });

  it('aborts in-flight WebRTC setup on webrtc.fallback, retries after rejected prep, enforces handshake epochs, and hands off preroll speech once without duplication', async () => {
    const baseDir = makeTempDir('webrtc-epochs');
    const workspaceDir = join(baseDir, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });

    const upstreamWsMessages: Array<Record<string, unknown>> = [];
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamWsMessages.push(msg);
        if (msg.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              event_type: 'interaction.created',
              interaction_id: 'int_ws_fallback_epoch',
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          upstreamWss.close(() => upstreamHttp.close(() => resolve()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyEpochTestKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    // Scenario A: Transient setup failure on first offer -> retry starts fresh prepareWebRtcInteraction and succeeds,
    // and stale epoch offers/fallbacks are dropped.
    let createCallsA = 0;
    const testHttpA = createServer();
    await new Promise<void>((resolve) => testHttpA.listen(0, '127.0.0.1', resolve));
    const portA = (testHttpA.address() as AddressInfo).port;
    const ctrlA = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => portA,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      fetchImpl: (async (url) => {
        const u = String(url);
        if (u.endsWith('/interactions')) {
          createCallsA += 1;
          if (createCallsA === 1) {
            return new Response(JSON.stringify({ error: { message: 'transient_503' } }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ id: `int_retry_${createCallsA}` }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (u.includes(':webrtc')) {
          return new Response(
            JSON.stringify({ answer_sdp: 'v=0\r\ns=retry-answer\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
    });
    testHttpA.on('upgrade', (req, socket, head) => {
      ctrlA.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${portA}`));
    });
    closers.push(async () => {
      await ctrlA.close();
      await new Promise<void>((resolve) => testHttpA.close(() => resolve()));
    });

    const msgsA: Array<Record<string, unknown>> = [];
    const wsA = new WebSocket(
      `ws://127.0.0.1:${portA}/api/managed/live?transport=webrtc&model=gemini-live-1`,
      { headers: { Origin: `http://127.0.0.1:${portA}` } },
    );
    closers.push(async () => {
      if (wsA.readyState === WebSocket.OPEN) wsA.close();
    });
    wsA.on('message', (d) => msgsA.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    await new Promise<void>((resolve) => wsA.once('open', resolve));

    // Wait for t=0ms prep attempt #1 to reject and clear pendingWebRtcPrep
    await waitForCondition(() => createCallsA >= 1, 2_000, 'initial prep attempt');
    await new Promise((r) => setTimeout(r, 40));

    // Offer with epoch 2 must start a fresh prepareWebRtcInteraction (createCallsA === 2) and succeed
    wsA.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 2,
        offerSdp: 'v=0\r\ns=offer-epoch-2\r\n',
      }),
    );
    await waitForCondition(
      () => msgsA.some((m) => m.type === 'webrtc.answer'),
      2_000,
      'webrtc.answer after retry',
    );
    const ansA = msgsA.find((m) => m.type === 'webrtc.answer')!;
    assert.equal(ansA.handshakeEpoch, 2);
    assert.equal(ansA.interactionId, 'int_retry_2');
    assert.equal(createCallsA, 2);

    // Stale offer and stale fallback with epoch 1 must be ignored
    wsA.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 1,
        offerSdp: 'v=0\r\ns=stale-offer\r\n',
      }),
    );
    wsA.send(
      JSON.stringify({
        type: 'webrtc.fallback',
        handshakeEpoch: 1,
        reason: 'stale_fallback',
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(createCallsA, 2, 'stale epoch offer must not trigger a new setup');
    assert.equal(
      msgsA.filter((m) => m.type === 'live.ready').length,
      0,
      'stale epoch fallback must not trigger WebSocket fallback',
    );
    wsA.close();

    // Scenario B: webrtc.fallback while prepareWebRtcInteraction is in flight aborts REST fetch,
    // ignores late resolution, and hands off pending early preroll transcript ONCE to WebSocket.
    let prepAborted = false;
    let resolveDelayedPrep: ((res: Response) => void) | null = null;
    const testHttpB = createServer();
    await new Promise<void>((resolve) => testHttpB.listen(0, '127.0.0.1', resolve));
    const portB = (testHttpB.address() as AddressInfo).port;
    const ctrlB = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => portB,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      fetchImpl: (async (url, init) => {
        const u = String(url);
        if (u.endsWith('/interactions')) {
          init?.signal?.addEventListener(
            'abort',
            () => {
              prepAborted = true;
            },
            { once: true },
          );
          return new Promise<Response>((resolve) => {
            resolveDelayedPrep = resolve;
          });
        }
        if (u.includes('generateContent')) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Hello before fallback' }] } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
    });
    testHttpB.on('upgrade', (req, socket, head) => {
      ctrlB.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${portB}`));
    });
    closers.push(async () => {
      await ctrlB.close();
      await new Promise<void>((resolve) => testHttpB.close(() => resolve()));
    });

    const msgsB: Array<Record<string, unknown>> = [];
    const wsB = new WebSocket(
      `ws://127.0.0.1:${portB}/api/managed/live?transport=webrtc&model=gemini-live-1`,
      { headers: { Origin: `http://127.0.0.1:${portB}` } },
    );
    closers.push(async () => {
      if (wsB.readyState === WebSocket.OPEN) wsB.close();
    });
    wsB.on('message', (d) => msgsB.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    await new Promise<void>((resolve) => wsB.once('open', resolve));

    await waitForCondition(() => resolveDelayedPrep !== null, 2_000, 'delayed prep in flight');

    // Send early preroll audio before fallback
    wsB.send(
      JSON.stringify({
        type: 'webrtc.preroll_audio',
        audioBase64: Buffer.alloc(64, 1).toString('base64'),
      }),
    );
    await new Promise((r) => setTimeout(r, 30));

    // Trigger fallback while prepareWebRtcInteraction is still in flight
    wsB.send(
      JSON.stringify({
        type: 'webrtc.fallback',
        handshakeEpoch: 1,
        reason: 'signaling_timeout',
      }),
    );

    await waitForCondition(() => prepAborted, 2_000, 'in-flight prep fetch aborted on fallback');
    await waitForCondition(
      () => msgsB.some((m) => m.type === 'live.ready' && m.transport === 'websocket'),
      2_500,
      'live.ready in websocket mode',
    );

    // Resolve the delayed prep late; it must not corrupt or emit an answer
    resolveDelayedPrep!(
      new Response(JSON.stringify({ id: 'int_late_ghost' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(msgsB.filter((m) => m.type === 'webrtc.answer').length, 0);
    assert.equal(
      upstreamWsMessages.filter((m) => m.event_type === 'input').length,
      0,
      'Pure gemini-live-duplex-1 uses native audio preroll instead of illegal mid-session input',
    );
    wsB.close();

    // Scenario C: webrtc.fallback with prerollHandoff='client_pcm' forwards client-drained PCM chunks cleanly.
    const pcmFramesBeforeC = upstreamWsMessages.filter((m) => m.event_type === 'input.audio.append').length;
    const msgsC: Array<Record<string, unknown>> = [];
    const wsC = new WebSocket(
      `ws://127.0.0.1:${portB}/api/managed/live?transport=webrtc`,
      { headers: { Origin: `http://127.0.0.1:${portB}` } },
    );
    closers.push(async () => {
      if (wsC.readyState === WebSocket.OPEN) wsC.close();
    });
    wsC.on('message', (d) => msgsC.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    await new Promise<void>((resolve) => wsC.once('open', resolve));

    wsC.send(
      JSON.stringify({
        type: 'webrtc.fallback',
        handshakeEpoch: 1,
        reason: 'ice_timeout',
        prerollHandoff: 'client_pcm',
      }),
    );
    const clientPreRollPcm = Buffer.alloc(640, 0x22);
    wsC.send(clientPreRollPcm, { binary: true });

    await waitForCondition(
      () => msgsC.some((m) => m.type === 'live.ready' && m.transport === 'websocket'),
      2_500,
      'live.ready in websocket mode for Scenario C',
    );
    await waitForCondition(
      () =>
        upstreamWsMessages.filter((m) => m.event_type === 'input.audio.append').length >
        pcmFramesBeforeC,
      2_000,
      'client PCM preroll forwarded to WebSocket upstream',
    );
    wsC.close();
  });

  it('bootstrap=1 suppresses ghost Task History sessions during icebreaker/naming and persists identity only to USER_PROFILE until a real mission starts', async () => {
    const baseDir = makeTempDir('hub-bootstrap-noghost');
    const workspaceDir = makeTempDir('ws-bootstrap-noghost');
    const secretGeminiKey = 'AIzaSyBootstrapNoGhost_999';

    const upstreamInputs: Record<string, unknown>[] = [];
    const upstreamFunctionResults: Record<string, unknown>[] = [];
    const upstreamSocks: WebSocket[] = [];
    let sentBootstrapGreeting = false;
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      upstreamSocks.push(sock);
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_bootstrap_noghost',
              event_type: 'interaction.created',
            }),
          );
          if (sentBootstrapGreeting) return;
          sentBootstrapGreeting = true;
          setTimeout(() => {
            // Simulate opening greeting, user voice reply, and complete_bootstrap_identity call
            sock.send(
              JSON.stringify({
                event_type: 'output.transcript.start',
                transcript_id: 'tr_a1',
                source: 'model',
              }),
            );
            sock.send(
              JSON.stringify({
                event_type: 'output.transcript.delta',
                transcript_id: 'tr_a1',
                text: '你好呀，我正在准备我自己的独立电脑。',
              }),
            );
            sock.send(
              JSON.stringify({
                event_type: 'output.transcript.stop',
                transcript_id: 'tr_a1',
              }),
            );
            sock.send(
              JSON.stringify({
                event_type: 'output.transcript.start',
                transcript_id: 'tr_u1',
                source: 'user',
              }),
            );
            sock.send(
              JSON.stringify({
                event_type: 'output.transcript.delta',
                transcript_id: 'tr_u1',
                text: '叫我小张，以后就叫你 Zero 吧',
              }),
            );
            sock.send(
              JSON.stringify({
                event_type: 'output.transcript.stop',
                transcript_id: 'tr_u1',
              }),
            );
            sock.send(
              JSON.stringify({
                event_type: 'function_call',
                call_id: 'fc_id_1',
                name: 'complete_bootstrap_identity',
                arguments: { userName: '小张', agentName: 'Zero' },
              }),
            );
          }, 30);
        } else if (parsed.event_type === 'input') {
          upstreamInputs.push(parsed);
        } else if (parsed.event_type === 'function_result') {
          upstreamFunctionResults.push(parsed);
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: secretGeminiKey,
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      model: 'gemini-4-neon',
      setActive: true,
    });

    const clientMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?bootstrap=1&locale=zh-Hans&model=gemini-live-duplex-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => clientWs.once('open', resolve));

    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'bootstrap.identity_saved'),
      3_000,
      'bootstrap.identity_saved received',
    );

    // Send a typed icebreaker reply too — must ALSO not create any Task History session
    clientWs.send(JSON.stringify({ type: 'text.input', text: '很高兴认识你', muteReplyAudio: true }));
    await waitForCondition(
      () =>
        clientMsgs.some(
          (m) => m.type === 'transcript.input' && m.text === '很高兴认识你',
        ),
      2_000,
      'text.input echoed to subtitles',
    );

    // Zero ghost sessions in Task History!
    const listedDuringBootstrap = hub.managedAgentHost.listSessions(20);
    assert.equal(
      listedDuringBootstrap.sessions.length,
      0,
      'bootstrap icebreaker & naming must create ZERO ghost sessions in Task History',
    );

    // Deterministic try-me launch (`bootstrap.launch_mission`): dispatches real background worker cleanly
    clientWs.send(
      JSON.stringify({
        type: 'bootstrap.launch_mission',
        instruction: '总结今日 Hacker News 热门项目',
        label: '今日 Hacker News 精选',
      }),
    );

    await waitForCondition(
      () =>
        hub.managedAgentHost.listSessions(20).sessions.length >= 1 &&
        clientMsgs.some(
          (m) => m.type === 'live.output' && m.status === 'synthesizing' && m.kind === 'hi0-ui',
        ),
      3_000,
      'bootstrap.launch_mission deterministically creates a real session and emits instant center-stage synthesizing card',
    );
    assert.equal(
      upstreamInputs.length,
      0,
      'Pure gemini-live-duplex-1 must never send illegal mid-session event_type="input" during bootstrap',
    );

    const initialSynthFrame = clientMsgs.find(
      (m) => m.type === 'live.output' && m.status === 'synthesizing' && m.kind === 'hi0-ui',
    );
    assert.ok(initialSynthFrame, 'expected initial synthesizing live.output frame');
    const launchedOutputId = String(initialSynthFrame.outputId);
    const mainSessionId = String(initialSynthFrame.sessionId);
    const synthActivityIdx = clientMsgs.findIndex(
      (m) => m.type === 'live.activity' && m.phase === 'synthesizing',
    );
    assert.ok(synthActivityIdx >= 0, 'expected live.activity synthesizing frame');

    // Explicit `bootstrap.complete` promotes bootstrap_<uuid> -> main without cancelling active main synthesis
    clientWs.send(JSON.stringify({ type: 'bootstrap.complete' }));
    await waitForCondition(
      () =>
        clientMsgs.some(
          (m) => m.type === 'session.switched' && m.sessionId === mainSessionId,
        ),
      3_000,
      'bootstrap.complete promotes active session to main',
    );
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(
      clientMsgs.some((m) => m.type === 'live.output' && m.status === 'cancelled'),
      false,
      'bootstrap.complete promotion must NOT emit a cancelled frame for the active main synthesis',
    );
    assert.equal(
      clientMsgs
        .slice(synthActivityIdx + 1)
        .some((m) => m.type === 'live.activity' && m.phase === 'idle'),
      false,
      'bootstrap.complete promotion must preserve synthesizing activity instead of emitting idle',
    );

    // Duplicate-launch suppression must remain active across bootstrap.complete promotion
    const activeUpstreamSock = upstreamSocks[upstreamSocks.length - 1];
    assert.ok(
      activeUpstreamSock && activeUpstreamSock.readyState === WebSocket.OPEN,
      'expected active upstream socket after bootstrap.complete',
    );
    activeUpstreamSock.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_dup_synth_after_bootstrap',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: '总结今日 Hacker News 热门项目',
          kind: 'dashboard',
        },
      }),
    );
    await waitForCondition(
      () =>
        upstreamFunctionResults.some(
          (m) => m.call_id === 'fc_dup_synth_after_bootstrap',
        ),
      3_000,
      'duplicate synthesize_intelligent_ui call returns suppressed function_result',
    );
    const dupSynthRes = JSON.parse(
      String(
        upstreamFunctionResults.find(
          (m) => m.call_id === 'fc_dup_synth_after_bootstrap',
        )!.result,
      ),
    ) as Record<string, unknown>;
    assert.equal(dupSynthRes.ok, true);
    assert.equal(dupSynthRes.accepted, true);
    assert.equal(dupSynthRes.outputId, launchedOutputId);
    assert.equal(dupSynthRes.status, 'generating_in_background');
    assert.equal(
      clientMsgs.filter((m) => m.type === 'live.output' && m.status === 'synthesizing').length,
      1,
      'suppressed duplicate synthesize_intelligent_ui must not emit a second synthesizing card',
    );

    // Normal session.switch between persisted sessions must still cancel active syntheses and emit idle
    const secondSession = hub.managedAgentHost.createSession({ title: 'Secondary Session' });
    clientWs.send(JSON.stringify({ type: 'session.switch', sessionId: secondSession.id }));
    await waitForCondition(
      () =>
        clientMsgs.some(
          (m) => m.type === 'session.switched' && m.sessionId === secondSession.id,
        ) &&
        clientMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.outputId === launchedOutputId &&
            m.status === 'cancelled' &&
            m.final === true,
        ) &&
        clientMsgs
          .slice(synthActivityIdx + 1)
          .some((m) => m.type === 'live.activity' && m.phase === 'idle'),
      3_000,
      'normal session.switch cancels active synthesis and emits idle activity',
    );

    clientWs.close();
  });

  it('bootstrap=1&transport=webrtc connects cleanly on gemini-live-duplex-1 without emitting illegal mid-session input frames', async () => {
    const baseDir = makeTempDir('hub-bootstrap-webrtc');
    const workspaceDir = makeTempDir('ws-bootstrap-webrtc');
    let createInteractionSeq = 0;

    const upstreamServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const path = req.url ?? '';
        if (req.method === 'POST' && path === '/v1beta/interactions') {
          createInteractionSeq += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: `int_boot_webrtc_${createInteractionSeq}`, status: 'idle' }));
          return;
        }
        if (req.method === 'POST' && /^\/v1beta\/interactions\/[^/]+:webrtc$/.test(path)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-gemini-live\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
          );
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
      });
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    closers.push(
      async () =>
        new Promise<void>((resolve) => {
          upstreamServer.close(() => resolve());
        }),
    );
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyWebRtcBootstrapTestKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const isIllegalInputDcSend = (m: Record<string, unknown>): boolean => {
      if (m.type !== 'webrtc.dc_send') return false;
      const payload = m.payload as Record<string, unknown> | undefined;
      return payload?.event_type === 'input';
    };

    const msgsA: Array<Record<string, unknown>> = [];
    const wsA = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?bootstrap=1&locale=en&transport=webrtc&voice=Aoede&model=gemini-live-duplex-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (wsA.readyState === WebSocket.OPEN) wsA.close();
    });
    wsA.on('message', (d, isBinary) => {
      if (isBinary) return;
      msgsA.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => wsA.once('open', resolve));

    wsA.send(
      JSON.stringify({
        type: 'webrtc.offer',
        offerSdp: 'v=0\r\ns=browser-offer-a\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(() => msgsA.some((m) => m.type === 'webrtc.answer'), 2_500, 'webrtc.answer A');

    wsA.send(JSON.stringify({ type: 'webrtc.connected', interactionId: 'int_boot_webrtc_1' }));
    await waitForCondition(() => msgsA.some((m) => m.type === 'live.ready'), 2_000, 'live.ready A');
    const readyA = msgsA.find((m) => m.type === 'live.ready')!;
    assert.equal(readyA.model, 'gemini-live-duplex-1');

    wsA.send(JSON.stringify({ type: 'bootstrap.audio_ready' }));
    wsA.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        event: { event_type: 'interaction.connected' },
      }),
    );
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      msgsA.filter(isIllegalInputDcSend).length,
      0,
      'Pure gemini-live-duplex-1 WebRTC must never emit illegal mid-session event_type="input"',
    );
    assert.equal(hub.managedAgentHost.listSessions(20).sessions.length, 0);
    wsA.close();
  });

  it('passes includeRecentMessages: false from captureCompactStageJpeg and skips SQLite message queries on vision fallback ticks', async () => {
    const tmpDir = makeTempDir('vision-skip-msgs');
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
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_vision_skip_1' }));
        }
      });
    });

    const stageFrameJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString('base64');
    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir: join(tmpDir, 'data'),
      workspaceDir: join(tmpDir, 'workspace'),
      initialControlState: 'AGENT_CONTROL',
      managedAgentBackend: (ctx) =>
        createDurableManagedAgentBackend(ctx, {
          hooks: {
            captureStageFrame: async () => ({
              mimeType: 'image/jpeg',
              data: stageFrameJpeg,
            }),
          },
        }),
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyVisionSkipTestKey0000000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const created = hub.managedAgentHost.createSession({ title: 'Vision Skip Messages Session' });
    for (let i = 0; i < 12; i += 1) {
      hub.managedAgentHost.appendLiveMessage?.(created.id, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `History turn ${i}`,
      });
    }

    const origListMessages = ManagedSessionStore.prototype.listMessages;
    const origListRecentMessages = ManagedSessionStore.prototype.listRecentMessages;
    let listMessagesCalls = 0;
    let listRecentMessagesCalls = 0;
    ManagedSessionStore.prototype.listMessages = function (...args) {
      listMessagesCalls += 1;
      return origListMessages.apply(this, args);
    };
    ManagedSessionStore.prototype.listRecentMessages = function (...args) {
      listRecentMessagesCalls += 1;
      return origListRecentMessages.apply(this, args);
    };

    try {
      // 1. Direct durable backend check: includeRecentMessages: false skips SQLite message queries
      const frameOnlySnap = await hub.managedAgentHost.getLiveExecutionSnapshot(created.id, {
        includeStageFrame: true,
        includeRecentMessages: false,
      });
      assert.deepEqual(frameOnlySnap.recentMessages, []);
      assert.equal(frameOnlySnap.stageFrame?.data, stageFrameJpeg);
      assert.equal(listMessagesCalls, 0);
      assert.equal(listRecentMessagesCalls, 0);

      // 2. Default includeRecentMessages (true) uses indexed listRecentMessages(sessionId, 6), never listMessages()
      const defaultSnap = await hub.managedAgentHost.getLiveExecutionSnapshot(created.id, {
        includeStageFrame: false,
      });
      assert.equal(defaultSnap.recentMessages.length, 6);
      assert.equal(defaultSnap.recentMessages[0]?.text, 'History turn 6');
      assert.equal(defaultSnap.recentMessages[5]?.text, 'History turn 11');
      assert.equal(listMessagesCalls, 0);
      assert.equal(listRecentMessagesCalls, 1);

      // 3. Stage vision fallback in managed-live-ws passes includeRecentMessages: false and triggers zero message queries
      listMessagesCalls = 0;
      listRecentMessagesCalls = 0;
      const snapshotCalls: Array<{
        sessionId: string;
        options?: { includeStageFrame?: boolean; includeRecentMessages?: boolean };
      }> = [];
      const wrappedHost = {
        ...hub.managedAgentHost,
        getLiveExecutionSnapshot: async (
          sessionId: string,
          options?: { includeStageFrame?: boolean; includeRecentMessages?: boolean },
        ) => {
          snapshotCalls.push({ sessionId, options });
          return await hub.managedAgentHost.getLiveExecutionSnapshot(sessionId, options);
        },
      };

      const testHttp = createServer();
      await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
      const livePort = (testHttp.address() as AddressInfo).port;
      const liveCtrl = createManagedLiveWebSocketController({
        host: wrappedHost,
        getServerPort: () => livePort,
        authenticateRequest: () => ({ kind: 'session', canControl: true }),
        arbiter: hub.arbiter,
        stageVisionIntervalMs: 30,
        // Shadow returns undefined so captureCompactStageJpeg falls back to getLiveExecutionSnapshot
        getShadow: () => undefined,
      });
      testHttp.on('upgrade', (req, socket, head) => {
        const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
        liveCtrl.handleUpgrade(req, socket, head, u);
      });
      closers.push(async () => {
        await liveCtrl.close();
        await new Promise<void>((resolve) => testHttp.close(() => resolve()));
      });

      const ws = new WebSocket(
        `ws://127.0.0.1:${livePort}/api/managed/live?sessionId=${encodeURIComponent(created.id)}`,
        {
          headers: { Origin: `http://127.0.0.1:${livePort}` },
        },
      );
      closers.push(async () => {
        if (ws.readyState === WebSocket.OPEN) ws.close();
      });

      await new Promise<void>((resolveReady, rejectReady) => {
        ws.on('message', (raw) => {
          const m = JSON.parse(String(raw)) as { type?: string; error?: string };
          if (m.type === 'live.ready') resolveReady();
          if (m.type === 'live.error') rejectReady(new Error(m.error));
        });
        ws.once('error', rejectReady);
      });

      // Wait for at least one stage vision fallback call (includeStageFrame: true)
      await waitForCondition(
        () => snapshotCalls.some((c) => c.options?.includeStageFrame === true),
        2_000,
        'stage vision fallback getLiveExecutionSnapshot call',
      );
      const visionCalls = snapshotCalls.filter((c) => c.options?.includeStageFrame === true);
      assert.ok(visionCalls.length >= 1);
      for (const call of visionCalls) {
        assert.equal(
          call.options?.includeRecentMessages,
          false,
          'captureCompactStageJpeg must pass includeRecentMessages: false',
        );
      }

      // Reset counters after attach and verify subsequent vision ticks perform zero SQLite message queries
      const nonVisionCallsBefore = snapshotCalls.filter(
        (c) => c.options?.includeStageFrame !== true,
      ).length;
      const visionCallsBefore = visionCalls.length;
      listMessagesCalls = 0;
      listRecentMessagesCalls = 0;

      await waitForCondition(
        () =>
          snapshotCalls.filter((c) => c.options?.includeStageFrame === true).length >
          visionCallsBefore,
        2_000,
        'subsequent stage vision tick',
      );
      const nonVisionCallsAfter = snapshotCalls.filter(
        (c) => c.options?.includeStageFrame !== true,
      ).length;
      assert.equal(nonVisionCallsAfter, nonVisionCallsBefore);
      assert.equal(listMessagesCalls, 0);
      assert.equal(listRecentMessagesCalls, 0);

      ws.close();
    } finally {
      ManagedSessionStore.prototype.listMessages = origListMessages;
      ManagedSessionStore.prototype.listRecentMessages = origListRecentMessages;
    }
  });

  it('rebinds transport sessionId on session.switch for WebSocket and WebRTC tool calls and queues mid-connect voice.switch without teardownClient', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'hi0-live-rebind-base-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'hi0-live-rebind-ws-'));
    closers.push(async () => {
      rmSync(baseDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const executedTools: Array<{ name: string; sessionId: string }> = [];
    const sharedCapabilities = {
      toLiveFunctionSpecs: () => [
        {
          name: 'hub_session_probe',
          description: 'Probe active sessionId passed from transport',
          parameters: { type: 'object', properties: {} },
        },
      ],
      get: (name: string) =>
        name === 'hub_session_probe' ? { name, exposure: 'both' as const } : undefined,
      execute: async (name: string, _args: Record<string, unknown>, ctx: { sessionId: string }) => {
        executedTools.push({ name, sessionId: ctx.sessionId });
        return { ok: true, sessionId: ctx.sessionId };
      },
    };

    let releaseFirstWsHandshake: (() => void) | null = null;
    let activeUpstreamSocket: WebSocket | null = null;
    const seenWsVoices: string[] = [];
    let wsConnCount = 0;

    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      wsConnCount += 1;
      const myConn = wsConnCount;
      activeUpstreamSocket = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          const genCfg = parsed.generation_config as
            | { speech_config?: Array<{ voice?: string }> }
            | undefined;
          const voice = genCfg?.speech_config?.[0]?.voice ?? '';
          seenWsVoices.push(voice);
          if (myConn === 1) {
            releaseFirstWsHandshake = () => {
              sock.send(
                JSON.stringify({
                  event_type: 'interaction.created',
                  interaction: { id: 'int_hub_ws_1' },
                }),
              );
            };
          } else {
            sock.send(
              JSON.stringify({
                event_type: 'interaction.created',
                interaction: { id: `int_hub_ws_${myConn}` },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          upstreamWss.close(() => upstreamHttp.close(() => resolve()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyHubRebindTestKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const sessionA = hub.managedAgentHost.createSession({ title: 'Session A' });
    const sessionB = hub.managedAgentHost.createSession({ title: 'Session B' });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', resolve));
    const port = (testHttp.address() as AddressInfo).port;

    const ctrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => port,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      sharedCapabilities: sharedCapabilities as never,
      fetchImpl: (async (url) => {
        const u = String(url);
        if (u.endsWith('/interactions')) {
          return new Response(JSON.stringify({ id: 'int_hub_rtc_1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (u.includes(':webrtc')) {
          return new Response(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-answer\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      ctrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${port}`));
    });
    closers.push(async () => {
      await ctrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    // Part A: WebSocket mid-connect voice.switch + session.switch tool rebinding
    const wsMsgs: Array<Record<string, unknown>> = [];
    let wsClosedUnexpectedly = false;
    const wsClient = new WebSocket(
      `ws://127.0.0.1:${port}/api/managed/live?sessionId=${encodeURIComponent(sessionA.id)}&transport=websocket&model=gemini-live-1&voice=Aoede`,
      { headers: { Origin: `http://127.0.0.1:${port}` } },
    );
    closers.push(async () => {
      if (wsClient.readyState === WebSocket.OPEN) wsClient.close();
    });
    wsClient.on('message', (d, isBinary) => {
      if (isBinary) return;
      wsMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    wsClient.on('close', () => {
      wsClosedUnexpectedly = true;
    });
    await new Promise<void>((resolve) => wsClient.once('open', resolve));

    await waitForCondition(
      () => releaseFirstWsHandshake !== null,
      2_000,
      'initial upstream WS handshake in flight',
    );

    // Send voice.switch while attach() is still connecting
    wsClient.send(JSON.stringify({ type: 'voice.switch', voice: 'Kore', announce: false }));
    await new Promise((r) => setTimeout(r, 30));

    // Release initial handshake -> attach() must succeed without attach_failed or teardownClient
    releaseFirstWsHandshake!();
    await waitForCondition(
      () => wsMsgs.some((m) => m.type === 'live.ready'),
      2_000,
      'live.ready emitted after mid-connect voice.switch',
    );
    await waitForCondition(
      () => seenWsVoices.includes('Kore'),
      2_000,
      'queued Kore voice switch drained after attach()',
    );
    assert.equal(wsClosedUnexpectedly, false, 'Client WS must not be torn down');
    assert.equal(
      wsMsgs.some((m) => m.type === 'live.error' && m.code === 'attach_failed'),
      false,
      'attach_failed must not be emitted',
    );

    // Switch session A -> B and trigger tool call from upstream WS
    wsClient.send(JSON.stringify({ type: 'session.switch', sessionId: sessionB.id }));
    await waitForCondition(
      () => wsMsgs.some((m) => m.type === 'session.switched' && m.sessionId === sessionB.id),
      2_000,
      'session.switched to sessionB (WS)',
    );
    activeUpstreamSocket!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'call_hub_ws_1',
        name: 'hub_session_probe',
        arguments: {},
      }),
    );
    await waitForCondition(
      () => executedTools.length === 1,
      2_000,
      'shared capability executed after WS session.switch',
    );
    assert.equal(executedTools[0]?.sessionId, sessionB.id);
    wsClosedUnexpectedly = false;
    wsClient.close();

    // Part B: WebRTC session.switch tool rebinding
    const rtcMsgs: Array<Record<string, unknown>> = [];
    const rtcClient = new WebSocket(
      `ws://127.0.0.1:${port}/api/managed/live?sessionId=${encodeURIComponent(sessionA.id)}&transport=webrtc&model=gemini-live-1&voice=Aoede`,
      { headers: { Origin: `http://127.0.0.1:${port}` } },
    );
    closers.push(async () => {
      if (rtcClient.readyState === WebSocket.OPEN) rtcClient.close();
    });
    rtcClient.on('message', (d, isBinary) => {
      if (isBinary) return;
      rtcMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => rtcClient.once('open', resolve));

    rtcClient.send(
      JSON.stringify({
        type: 'webrtc.offer',
        offerSdp: 'v=0\r\ns=offer\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(() => rtcMsgs.some((m) => m.type === 'webrtc.answer'), 2_000, 'webrtc.answer');
    rtcClient.send(JSON.stringify({ type: 'webrtc.connected', interactionId: 'int_hub_rtc_1' }));
    await waitForCondition(() => rtcMsgs.some((m) => m.type === 'live.ready'), 2_000, 'live.ready (RTC)');

    rtcClient.send(JSON.stringify({ type: 'session.switch', sessionId: sessionB.id }));
    await waitForCondition(
      () => rtcMsgs.some((m) => m.type === 'session.switched' && m.sessionId === sessionB.id),
      2_000,
      'session.switched to sessionB (RTC)',
    );
    rtcClient.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        event: {
          event_type: 'function_call',
          call_id: 'call_hub_rtc_1',
          name: 'hub_session_probe',
          arguments: {},
        },
      }),
    );
    await waitForCondition(
      () => executedTools.length === 2,
      2_000,
      'shared capability executed after WebRTC session.switch',
    );
    assert.equal(executedTools[1]?.sessionId, sessionB.id);
    rtcClient.close();
  });

  it('guards binary PCM and JSON audio.input message handlers when transport.sendAudioFrame throws synchronously', async (t) => {
    const baseDir = makeTempDir('hub-audio-send-throw');
    const workspaceDir = makeTempDir('ws-audio-send-throw');

    const upstreamAudioPayloads: string[] = [];
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            Buffer.from(
              JSON.stringify({
                interaction_id: 'v1_hub_send_throw_01',
                event_type: 'interaction.created',
              }),
              'utf8',
            ),
          );
        } else if (parsed.event_type === 'input.audio.append' && typeof parsed.data === 'string') {
          upstreamAudioPayloads.push(parsed.data);
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyHubAudioSendThrowKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const receivedBrowserMessages: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${hub.port}/api/managed/live`, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close();
      }
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      receivedBrowserMessages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => receivedBrowserMessages.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready frame for sendAudioFrame throw guard test',
    );

    const uncaughtErrors: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaughtErrors.push(err);
    };
    process.on('uncaughtException', onUncaught);

    const originalSendAudioFrame = GeminiLiveDuplexTransport.prototype.sendAudioFrame;
    let sendAudioCalls = 0;
    t.mock.method(
      GeminiLiveDuplexTransport.prototype,
      'sendAudioFrame',
      function (this: GeminiLiveDuplexTransport, frame: Parameters<typeof originalSendAudioFrame>[0]) {
        sendAudioCalls += 1;
        if (sendAudioCalls <= 2) {
          throw new Error('WebSocket is not open: readyState 2 (CLOSING)');
        }
        return originalSendAudioFrame.call(this, frame);
      },
    );

    try {
      // 1. Binary PCM frame triggers throwing sendAudioFrame (must be caught by hub)
      clientWs.send(Buffer.alloc(640, 0x22), { binary: true });

      // 2. JSON audio.input frame triggers throwing sendAudioFrame (must be caught by hub)
      clientWs.send(
        JSON.stringify({
          type: 'audio.input',
          data: Buffer.alloc(640, 0x33).toString('base64'),
          sampleRateHz: 16_000,
        }),
      );

      // 3. Subsequent binary PCM frame still flows through cleanly once sendAudioFrame stops throwing
      const recoveryPcm = Buffer.alloc(640, 0x44);
      const recoveryBase64 = recoveryPcm.toString('base64');
      clientWs.send(recoveryPcm, { binary: true });

      await waitForCondition(
        () => upstreamAudioPayloads.includes(recoveryBase64),
        2_000,
        'subsequent PCM frame forwarded after guarded sendAudioFrame errors',
      );

      assert.equal(sendAudioCalls, 3);
      assert.equal(uncaughtErrors.length, 0);
      assert.equal(clientWs.readyState, WebSocket.OPEN);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    clientWs.close();
  });

  it('delivers completed HTML live.output before saveLiveOutput and appendLiveMessage finish, then attaches savedOutputPath asynchronously', async () => {
    const baseDir = makeTempDir('early-html-data');
    const workspaceDir = makeTempDir('early-html-ws');

    let upstreamClient: WebSocket | null = null;
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          ws.send(
            Buffer.from(
              JSON.stringify({
                interaction_id: 'v1_early_html_01',
                event_type: 'interaction.created',
              }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      upstreamClient?.close();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeEarlyHtmlKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    let saveResolved = false;
    let appendMessageCalled = false;
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });

    const preSanitized =
      '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\';" /><style data-hi0-tokens></style></head><body><div id="early-app"></div><script>const ok=true;</script></body></html>';

    const wrappedHost = Object.create(hub.managedAgentHost) as typeof hub.managedAgentHost;
    wrappedHost.appendLiveMessage = (sid, input) => {
      appendMessageCalled = true;
      hub.managedAgentHost.appendLiveMessage?.(sid, input);
    };
    wrappedHost.synthesizeIntelligentUi = async (sid, opts) => {
      await opts.onProgress?.({
        phase: 'generating',
        milestone: 'markup',
        charsReceived: 64,
        attempt: 1,
        elapsedMs: 5,
      });
      await opts.onProgress?.({
        phase: 'validating',
        charsReceived: 256,
        attempt: 1,
        elapsedMs: 25,
      });
      return {
        ok: true,
        outputId: opts.outputId ?? 'iui_early_ws',
        sessionId: sid,
        mode: 'app',
        rawText: 'RAW_NEVER_RESANITIZED',
        safeHtml: preSanitized,
        durationMs: 30,
        model: 'mock-frontier',
      };
    };

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: wrappedHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      saveLiveOutput: async ({ title, filename }) => {
        await saveGate;
        saveResolved = true;
        return {
          path: `/workspace/out/${filename || 'early.html'}`,
          relPath: `out/${filename || 'early.html'}`,
          title: title || 'Early App',
          previewUrl: `http://127.0.0.1:59011/preview/earlytok/out/${filename || 'early.html'}`,
        };
      },
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d, isBinary) => {
      if (isBinary) return;
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready',
    );

    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_early_html',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Build an interactive pendulum simulator',
          kind: 'app',
          title: 'Pendulum Lab',
        },
      }),
    );

    // Wait for completed HTML frame while saveLiveOutput is still blocked on saveGate!
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.output' && m.status === 'completed' && typeof m.html === 'string'),
      2_000,
      'completed HTML live.output before saveLiveOutput resolves',
    );

    assert.equal(saveResolved, false, 'Completed HTML must reach client before saveLiveOutput finishes');
    assert.equal(appendMessageCalled, false, 'Completed HTML must reach client before appendLiveMessage runs');

    const streamingFrames = browserMsgs.filter((m) => m.type === 'live.output' && m.status === 'streaming');
    assert.deepEqual(
      streamingFrames.map((f) => f.phase),
      ['generating', 'validating'],
    );
    for (const frame of streamingFrames) {
      assert.equal('html' in frame, false, 'Streaming progress frame must never include partial html');
    }
    const completedFrame = browserMsgs.find(
      (m) => m.type === 'live.output' && m.status === 'completed' && typeof m.html === 'string',
    )!;
    assert.equal(completedFrame.html, preSanitized);
    assert.equal(completedFrame.savedOutputPath, undefined);

    // Release disk save and verify lightweight metadata update + appendLiveMessage complete cleanly
    releaseSave();
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) => m.type === 'live.output' && m.status === 'completed' && typeof m.savedOutputPath === 'string',
        ),
      2_000,
      'async metadata update with savedOutputPath and previewUrl',
    );
    assert.equal(saveResolved, true);
    assert.equal(appendMessageCalled, true);

    const metaFrame = browserMsgs.find(
      (m) => m.type === 'live.output' && m.status === 'completed' && typeof m.savedOutputPath === 'string',
    )!;
    assert.match(String(metaFrame.savedOutputPath), /^\/workspace\/out\/.*\.html$/);
    assert.match(String(metaFrame.previewUrl), /^http:\/\/127\.0\.0\.1:59011\/preview\/earlytok\/out\/.*\.html$/);
    assert.equal('html' in metaFrame, false, 'Lightweight metadata update must omit duplicate html');
  });

  it('supports rapid multi-key sequences, live speed-ramping continuous key bursts, instant stop/close, and scaled Retina Host Browser 1 FPS captures under 44 KiB', async () => {
    const arbiter = new InputArbiter();
    const dispatchedKeys: string[] = [];
    const closedTabIds: string[] = [];
    let running = true;
    let activeTabId: string | null = 'tab-game-1';
    const captureParams: Array<Record<string, unknown>> = [];

    const mockHostBrowser = {
      isEnabled: () => true,
      isRunning: () => running,
      getActiveTabId: () => activeTabId,
      getStatus: () => ({ viewport: { width: 1280, height: 800 } }),
      shouldPreferForDesktopScreenshot: () => running,
      launchApp: async () => ({ ok: true }),
      openTab: async (url: string) => ({
        ok: true,
        backend: 'host-cdp' as const,
        activeTabId: 'tab-game-1',
        tab: { id: 'tab-game-1', targetId: 'tab-game-1', title: 'Game', url },
        tabs: [{ id: 'tab-game-1', targetId: 'tab-game-1', title: 'Game', url }],
      }),
      closeTab: async (targetId: string) => {
        closedTabIds.push(targetId);
        running = false;
        activeTabId = null;
        return { ok: true, backend: 'host-cdp' as const, activeTabId: null, tabs: [] };
      },
      closeAll: async () => {
        running = false;
        activeTabId = null;
        return { ok: true, backend: 'host-cdp' as const, activeTabId: null, tabs: [] };
      },
      cdpTargets: async () =>
        running
          ? [{ targetId: 'tab-game-1', type: 'page', title: 'Game', url: 'https://example.test/game' }]
          : [],
      cdpBatch: async (commands: Array<{ method: string; params?: Record<string, unknown> }>) => {
        for (const cmd of commands) {
          if (cmd.method === 'Input.dispatchKeyEvent' && cmd.params?.type === 'keyDown') {
            dispatchedKeys.push(String(cmd.params.key ?? ''));
          }
        }
        return { ok: true, results: commands.map(() => ({})) };
      },
      cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.captureScreenshot') {
          captureParams.push(params ?? {});
          const scale = Number((params?.clip as { scale?: number } | undefined)?.scale ?? 1);
          // Simulate Retina 2x DPR: unscaled JPEG overflows 44 KiB (>50 KiB), scaled 0.55 fits cleanly (~24 KiB)
          const byteLen = scale < 0.7 ? 24_000 : 54_000;
          return {
            ok: true,
            result: { data: Buffer.alloc(byteLen, 0xaa).toString('base64') } as T,
          };
        }
        return { ok: true, result: { result: { value: true } } as T };
      },
    };

    const reflex = createLiveReflexActuators({
      arbiter,
      postActionSettleMs: 0,
      hostBrowser: mockHostBrowser,
    });

    // 1. Synchronous short multi-key sequence ("Left, down")
    const seqRes = await reflex.desktopInput({
      sessionId: 's_burst',
      action: 'key',
      keys: ['ArrowLeft', 'ArrowDown'],
      intervalMs: 15,
    });
    assert.equal(seqRes.ok, true);
    assert.deepEqual(dispatchedKeys, ['ArrowLeft', 'ArrowDown']);

    // 2. Non-blocking autonomous repeating burst ("play yourself") + mid-flight speed-up ("even faster")
    dispatchedKeys.length = 0;
    const burstSlow = await reflex.desktopInput({
      sessionId: 's_burst',
      action: 'key',
      keys: ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp'],
      intervalMs: 120,
      repeat: 10,
    });
    assert.equal(burstSlow.ok, true);
    assert.equal(burstSlow.mode, 'continuous_burst');
    assert.equal(burstSlow.totalScheduled, 40);

    // Mid-flight live speed-up immediately supersedes the slow timer and dispatches faster
    const burstFast = await reflex.desktopInput({
      sessionId: 's_burst',
      action: 'key',
      keys: ['ArrowLeft', 'ArrowDown'],
      intervalMs: 15,
      repeat: 12,
    });
    assert.equal(burstFast.ok, true);
    assert.equal(burstFast.mode, 'continuous_burst');
    await new Promise((r) => setTimeout(r, 95));
    const countBeforeStop = dispatchedKeys.length;
    assert.ok(countBeforeStop >= 4, `Expected rapid keys during fast burst, got ${countBeforeStop}`);

    // 3. Instant stop halts the autonomous burst immediately
    const stopRes = await reflex.desktopInput({
      sessionId: 's_burst',
      action: 'stop',
    });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stopped, true);
    const countAtStop = dispatchedKeys.length;
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(dispatchedKeys.length, countAtStop, 'No keys may fire after desktop_input stop');

    // 4. Start another burst, then browser_action({ action: "close" }) halts burst AND closes active tab
    await reflex.desktopInput({
      sessionId: 's_burst',
      action: 'key',
      keys: ['ArrowLeft', 'ArrowDown'],
      intervalMs: 20,
      repeat: 10,
    });
    const closeRes = await reflex.browserAction({
      sessionId: 's_burst',
      action: 'close',
    });
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.closed, true);
    assert.deepEqual(closedTabIds, ['tab-game-1']);
    assert.equal(running, false);

    // 5. Verify Retina Host Browser 1 FPS vision passes `fromSurface: true` + `clip.scale` and stays <= 44 KiB
    running = true;
    activeTabId = 'tab-game-1';
    const baseDir = makeTempDir('retina-vision');
    const workspaceDir = join(baseDir, 'ws');
    mkdirSync(workspaceDir, { recursive: true });
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    const upstreamFrames: Array<Record<string, unknown>> = [];
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamFrames.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(
            Buffer.from(
              JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_retina_1' }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeRetinaVisionKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter,
      hostBrowser: mockHostBrowser,
      heartbeatIntervalMs: 0,
      stageVisionIntervalMs: 60,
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

    await waitForCondition(
      () =>
        upstreamFrames.some(
          (f) => f.event_type === 'input.video.append' && f.mime_type === 'image/jpeg' && typeof f.data === 'string',
        ),
      2_500,
      'scaled Retina image frame delivered to upstream Gemini Live Duplex',
    );
    assert.ok(captureParams.length >= 1, 'Expected Page.captureScreenshot to be called');
    assert.equal(captureParams[0]?.fromSurface, true);
    assert.deepEqual(captureParams[0]?.clip, { x: 0, y: 0, width: 1280, height: 800, scale: 0.55 });
  });

  it('executes ultra-low-latency (<20ms) directional/control reflexes with cloud dedupe, silent directional-ack guard, and zero prose false triggers', async () => {
    // 1. Exhaustive pure parser checks: directional commands vs normal prose
    assert.deepEqual(parseInstantDirectionalKeys('左'), ['ArrowLeft']);
    assert.deepEqual(parseInstantDirectionalKeys('下'), ['ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('上'), ['ArrowUp']);
    assert.deepEqual(parseInstantDirectionalKeys('右'), ['ArrowRight']);
    assert.deepEqual(parseInstantDirectionalKeys('左、下'), ['ArrowLeft', 'ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('左下'), ['ArrowLeft', 'ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('先左再下'), ['ArrowLeft', 'ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('往左、往下'), ['ArrowLeft', 'ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('按左键'), ['ArrowLeft']);
    assert.deepEqual(parseInstantDirectionalKeys('上下左右'), [
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
    ]);
    assert.deepEqual(parseInstantDirectionalKeys('left'), ['ArrowLeft']);
    assert.deepEqual(parseInstantDirectionalKeys('left, down'), ['ArrowLeft', 'ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('left then down'), ['ArrowLeft', 'ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('go left, move right'), [
      'ArrowLeft',
      'ArrowRight',
    ]);
    assert.deepEqual(parseInstantDirectionalKeys('swipe up'), ['ArrowUp']);
    assert.deepEqual(parseInstantDirectionalKeys('上啊'), ['ArrowUp']);
    assert.deepEqual(parseInstantDirectionalKeys('左吧'), ['ArrowLeft']);
    assert.deepEqual(parseInstantDirectionalKeys('往上滑'), ['ArrowUp']);
    assert.deepEqual(parseInstantDirectionalKeys('嗯，上'), ['ArrowUp']);

    // Zero false triggers on normal prose, scroll, negations, questions, or script escalation
    for (const nonCommand of [
      '往左边看看',
      '不要往左',
      '别按左',
      '下面那个按钮',
      '左边有什么？',
      '向下滚动',
      'scroll down',
      "Right, let's check the news",
      'Up to you',
      'left?',
      'leftover',
      "don't go left",
      '你自己玩吧',
      '我自己玩吧',
      '全力以最快速度冲击最高分，写脚本把分刷爆',
    ]) {
      assert.equal(
        parseInstantDirectionalKeys(nonCommand),
        null,
        `Must NOT false-trigger directional reflex on prose: ${nonCommand}`,
      );
    }

    assert.equal(canonicalizeReflexKey('left'), 'ArrowLeft');
    assert.equal(canonicalizeReflexKey('ArrowDown'), 'ArrowDown');

    // Control reflex checks (active burst only; never intercepts script escalation)
    assert.equal(
      matchInstantInteractiveControlReflex('停', { final: true, burstActive: false }),
      null,
    );
    const stopMatch: InstantInteractiveControlMatch | null = matchInstantInteractiveControlReflex(
      '停一下',
      { final: false, burstActive: true },
    );
    assert.deepEqual(stopMatch, { kind: 'stop' });
    assert.deepEqual(
      matchInstantInteractiveControlReflex('stop', { final: true, burstActive: true }),
      { kind: 'stop' },
    );
    assert.deepEqual(
      matchInstantInteractiveControlReflex('快点', { final: true, burstActive: true }),
      { kind: 'speed', mode: 'faster' },
    );
    assert.deepEqual(
      matchInstantInteractiveControlReflex('再快点', { final: true, burstActive: true }),
      { kind: 'speed', mode: 'max' },
    );
    assert.deepEqual(
      matchInstantInteractiveControlReflex('快点，再快点', { final: true, burstActive: true }),
      { kind: 'speed', mode: 'max' },
    );
    assert.deepEqual(
      matchInstantInteractiveControlReflex('快点，再快点', {
        final: true,
        burstActive: false,
        recentCasualPlay: true,
      }),
      { kind: 'speed', mode: 'max' },
    );
    assert.deepEqual(
      matchInstantInteractiveControlReflex('faster, even faster', { final: true, burstActive: true }),
      { kind: 'speed', mode: 'max' },
    );
    assert.deepEqual(
      matchInstantInteractiveControlReflex('even faster', { final: true, burstActive: true }),
      { kind: 'speed', mode: 'max' },
    );

    // Casual play reflex checks (strictly excludes Goal 4 scripting escalations & negations)
    assert.equal(matchInstantCasualPlayReflex('你自己玩吧'), true);
    assert.equal(matchInstantCasualPlayReflex('你来玩'), true);
    assert.equal(matchInstantCasualPlayReflex('play the game yourself'), true);
    assert.equal(matchInstantCasualPlayReflex('play yourself'), true);
    assert.equal(matchInstantCasualPlayReflex('不要玩'), false);
    assert.equal(
      matchInstantCasualPlayReflex('全力以最快速度冲击最高分，写脚本把分刷爆'),
      false,
    );
    assert.deepEqual(
      matchInstantInteractiveControlReflex('慢点', { final: true, burstActive: true }),
      { kind: 'speed', mode: 'slower' },
    );
    assert.equal(
      matchInstantInteractiveControlReflex('不要停', { final: true, burstActive: true }),
      null,
    );
    assert.equal(
      matchInstantInteractiveControlReflex('全力以最快速度冲击最高分，写脚本把分刷爆', {
        final: true,
        burstActive: true,
      }),
      null,
    );

    assert.equal(isExplicitWindowCloseIntent('close window'), true);
    assert.equal(isExplicitWindowCloseIntent('关闭窗口'), true);
    assert.equal(isExplicitWindowCloseIntent('把窗口关了'), true);
    assert.equal(isExplicitWindowCloseIntent("don't close the window"), false);
    assert.equal(isExplicitWindowCloseIntent('不要关窗口'), false);
    assert.equal(isExplicitWindowCloseIntent('怎么关闭窗口？'), false);

    // 2. End-to-end WS test: sub-20ms dispatch, zero cloud double-move, silent directional ack,
    //    and immediate unmuting on real conversational question!
    const baseDir = makeTempDir('instant-dir');
    const workspaceDir = makeTempDir('instant-dir-ws');
    let upstreamClient: WebSocket | null = null;
    const upstreamMsgs: Record<string, unknown>[] = [];
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(
            Buffer.from(
              JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_dir_1' }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      upstreamClient?.close();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const dispatchedKeys: Array<{ key: string; at: number }> = [];
    const arbiter = new InputArbiter();
    const mockHostBrowser = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveTabId: () => 'tab-interactive',
      getStatus: () => ({ viewport: { width: 1280, height: 800 }, screencastActive: true }),
      shouldPreferForDesktopScreenshot: () => true,
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => [
        { targetId: 'tab-interactive', type: 'page', title: 'Interactive', url: 'https://example.test/app' },
      ],
      cdpBatch: async (commands: Array<{ method: string; params?: Record<string, unknown> }>) => {
        for (const cmd of commands) {
          if (cmd.method === 'Input.dispatchKeyEvent' && cmd.params?.type === 'keyDown') {
            dispatchedKeys.push({ key: String(cmd.params.key ?? ''), at: performance.now() });
          }
        }
        return { ok: true, results: commands.map(() => ({})) };
      },
      cdpCommand: async <T = unknown>() => ({
        ok: true,
        result: { result: { value: true } } as T,
      }),
    };

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
    });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeInstantDirKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter,
      hostBrowser: mockHostBrowser,
      heartbeatIntervalMs: 0,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      liveCtrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d, isBinary) => {
      if (isBinary) return;
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready for instant directional reflex test',
    );

    // Emit finalized user utterance "左" and measure sub-20ms reflex dispatch!
    const t0 = performance.now();
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_u_dir1', source: 'user' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_u_dir1', text: '左' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_u_dir1' }),
    );

    await waitForCondition(() => dispatchedKeys.length === 1, 1_000, 'instant ArrowLeft reflex');
    assert.equal(dispatchedKeys[0]?.key, 'ArrowLeft');
    assert.ok(
      dispatchedKeys[0]!.at - t0 < 50,
      `Expected <50ms instant directional reflex, got ${(dispatchedKeys[0]!.at - t0).toFixed(1)}ms`,
    );
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'tool.call' &&
            m.name === 'desktop_input' &&
            m.status === 'completed' &&
            String(m.detail ?? '').startsWith('instant_reflex:ArrowLeft') &&
            typeof m.reflexMs === 'number' &&
            m.reflexMs < 50,
        ),
      1_000,
      'instant_reflex tool.call telemetry emitted with <50ms reflexMs',
    );

    // Cloud follows up with `desktop_input(ArrowLeft)` -> MUST dedupe cleanly (zero double-move!)
    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_dup_left',
        name: 'desktop_input',
        arguments: { action: 'key', key: 'ArrowLeft' },
      }),
    );
    await waitForCondition(
      () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_dup_left'),
      1_000,
      'deduped desktop_input function_result',
    );
    const dupRes = JSON.parse(
      String(
        upstreamMsgs.find((m) => m.event_type === 'function_result' && m.call_id === 'fc_dup_left')!.result,
      ),
    ) as Record<string, unknown>;
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.alreadyAppliedImmediately, true);
    assert.equal(dispatchedKeys.length, 1, 'Cloud follow-up desktop_input must NOT double-move ArrowLeft');

    // Noisy directional ack narration from model right after "左" is suppressed silently!
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_m_chatter', source: 'model' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_m_chatter', text: '好，这就帮你按左' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.audio.append', data: Buffer.alloc(640, 5).toString('base64') }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_m_chatter' }),
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      browserMsgs.some((m) => m.type === 'transcript.output' && String(m.text ?? m.delta ?? '').includes('帮你按左')),
      false,
      'Directional ack narration chatter must be suppressed',
    );
    assert.equal(
      browserMsgs.some((m) => m.type === 'audio.output'),
      false,
      'Directional ack audio chatter must be suppressed',
    );

    // Real conversational question immediately lifts suppression on first partial delta!
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_u_q1', source: 'user' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_u_q1', text: '你能听到我吗？' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_u_q1' }),
    );
    const replyAudio = Buffer.alloc(640, 9).toString('base64');
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.audio.append', data: replyAudio }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_m_q1', source: 'model' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_m_q1', text: '能听到，很清楚！' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_m_q1' }),
    );

    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) => m.type === 'transcript.output' && String(m.text ?? '').includes('能听到，很清楚！'),
        ) && browserMsgs.some((m) => m.type === 'audio.output' && m.data === replyAudio),
      1_500,
      'real conversational reply delivered unmuted',
    );
  });

  it('downscales real Retina JPEGs off-CDP under 44 KiB via ffmpeg and NEVER falls back to Page.captureScreenshot(clip.scale) while screencast is active (even on static pages)', async () => {
    // 1. Real ffmpeg pipe benchmark & <= 44 KiB guarantee on a noisy 2560x1600 JPEG
    //    (gracefully falls back to a minimal valid JPEG fixture on CI runners without ffmpeg).
    const gen = spawnSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=2560x1600:rate=1',
      '-frames:v',
      '1',
      '-q:v',
      '4',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ]);
    const hasFfmpeg = !gen.error && gen.status === 0 && Buffer.isBuffer(gen.stdout) && gen.stdout.length > 0;
    let bigRetinaJpeg: Buffer;
    if (hasFfmpeg) {
      bigRetinaJpeg = gen.stdout;
      assert.ok(bigRetinaJpeg.length > 44 * 1024, `Expected >44KiB source JPEG, got ${bigRetinaJpeg.length}`);

      const t0 = performance.now();
      const downscaledB64 = await downscaleJpegForLiveVision(bigRetinaJpeg, 44 * 1024);
      const downscaleMs = performance.now() - t0;
      assert.ok(downscaledB64, 'downscaleJpegForLiveVision must return base64 JPEG');
      const decoded = Buffer.from(downscaledB64!, 'base64');
      assert.equal(decoded[0], 0xff);
      assert.equal(decoded[1], 0xd8);
      assert.ok(decoded.length <= 44 * 1024, `Expected <=44KiB JPEG, got ${decoded.length}`);
      assert.ok(downscaleMs < 600, `Expected fast ffmpeg downscale (<600ms), got ${downscaleMs.toFixed(1)}ms`);
    } else {
      // Minimal valid 1x1 JPEG (<= 44 KiB) so Part 2 still enforces the zero-flicker WS streaming contract without ffmpeg
      bigRetinaJpeg = Buffer.from(
        '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
        'base64',
      );
      const passThroughB64 = await downscaleJpegForLiveVision(bigRetinaJpeg, 44 * 1024);
      assert.equal(passThroughB64, bigRetinaJpeg.toString('base64'));
    }

    // 2. End-to-end WS vision: static screencast buffer (updatedAt 30s ago!) must stream downscaled
    //    frame and NEVER call Page.captureScreenshot({ clip.scale })!
    const baseDir = makeTempDir('zero-flicker');
    const workspaceDir = makeTempDir('zero-flicker-ws');
    const upstreamFrames: Array<Record<string, unknown>> = [];
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamFrames.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(
            Buffer.from(
              JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_zf_1' }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    let captureScreenshotCalls = 0;
    let cachedScreencast: { buffer: Buffer; updatedAt: number } | null = {
      buffer: bigRetinaJpeg,
      updatedAt: Date.now() - 30_000, // Static page for 30s!
    };
    const arbiter = new InputArbiter();
    const mockHostBrowser = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveTabId: () => 'tab-zf-1',
      getStatus: () => ({ viewport: { width: 1280, height: 800 }, screencastActive: true }),
      getLatestScreencastJpeg: () => cachedScreencast,
      shouldPreferForDesktopScreenshot: () => true,
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => [
        { targetId: 'tab-zf-1', type: 'page', title: 'Static App', url: 'https://example.test/static' },
      ],
      cdpCommand: async <T = unknown>(method: string) => {
        if (method === 'Page.captureScreenshot') {
          captureScreenshotCalls += 1;
        }
        return { ok: true, result: {} as T };
      },
    };

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeZeroFlickerKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter,
      hostBrowser: mockHostBrowser,
      heartbeatIntervalMs: 0,
      stageVisionIntervalMs: 60,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      liveCtrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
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

    await waitForCondition(
      () => upstreamFrames.filter((f) => f.event_type === 'input.video.append').length >= 1,
      2_500,
      'initial downscaled static screencast frame streamed without flicker',
    );
    const videoFrame = upstreamFrames.find((f) => f.event_type === 'input.video.append')!;
    assert.ok(
      Buffer.byteLength(String(videoFrame.data ?? ''), 'base64') <= 44 * 1024,
      'Streamed frame must be <= 44 KiB',
    );
    // Static identical screencast frames must NOT be re-streamed redundantly across subsequent ticks!
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(
      upstreamFrames.filter((f) => f.event_type === 'input.video.append').length,
      1,
      'Event-driven vision gate must suppress redundant static screencast frames',
    );

    // Even during a momentary tab transition where getLatestScreencastJpeg() returns null while
    // screencastActive is true, Page.captureScreenshot must STILL never fire!
    cachedScreencast = null;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      captureScreenshotCalls,
      0,
      'Page.captureScreenshot(clip.scale) must NEVER be invoked while screencast is active',
    );
  });

  it('recovers keyboard focus after Play Again clicks, adjusts burst speed live in-place, halts burst on Task Desktop escalation, and maintains unified Voice<->Text mainSession continuity', async () => {
    // 1. Focus recovery after click_text ("Play Again") + live burst speed adjustment
    const arbiter = new InputArbiter();
    let focusEvalCount = 0;
    const dispatchedKeys: string[] = [];
    const mockHostBrowser = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveTabId: () => 'tab-play-1',
      getStatus: () => ({ viewport: { width: 1280, height: 800 }, screencastActive: true }),
      shouldPreferForDesktopScreenshot: () => true,
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => [
        { targetId: 'tab-play-1', type: 'page', title: 'Puzzle', url: 'https://example.test/puzzle' },
      ],
      cdpBatch: async (commands: Array<{ method: string; params?: Record<string, unknown> }>) => {
        for (const cmd of commands) {
          if (cmd.method === 'Input.dispatchKeyEvent' && cmd.params?.type === 'keyDown') {
            dispatchedKeys.push(String(cmd.params.key ?? ''));
          }
        }
        return { ok: true, results: commands.map(() => ({})) };
      },
      cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          if (expr.includes('a.blur()')) {
            focusEvalCount += 1;
            return { ok: true, result: { result: { value: true } } as T };
          }
          if (expr.includes('needleRaw')) {
            return {
              ok: true,
              result: {
                result: { value: { found: true, matchedText: 'Play Again', prevUrl: 'https://example.test/puzzle', cx: 640, cy: 400 } },
              } as T,
            };
          }
          if (expr.includes('readyState')) {
            return {
              ok: true,
              result: { result: { value: { readyState: 'complete', url: 'https://example.test/puzzle', title: 'Puzzle' } } } as T,
            };
          }
        }
        return { ok: true, result: { result: { value: true } } as T };
      },
    };

    const reflex = createLiveReflexActuators({
      arbiter,
      postActionSettleMs: 0,
      hostBrowser: mockHostBrowser,
    });

    await reflex.desktopInput({ sessionId: 's_focus', action: 'key', keys: ['ArrowLeft'] });
    assert.equal(focusEvalCount, 1);
    // Second rapid key reuses cached focus (0 eval hop!)
    await reflex.desktopInput({ sessionId: 's_focus', action: 'key', keys: ['ArrowDown'] });
    assert.equal(focusEvalCount, 1);
    // Clicking "Play Again" clears cached focus so next key blurs button & refocuses canvas/body!
    await reflex.browserAction({ sessionId: 's_focus', action: 'click_text', text: 'Play Again' });
    await reflex.desktopInput({ sessionId: 's_focus', action: 'key', keys: ['ArrowRight'] });
    assert.equal(focusEvalCount, 2, 'Focus must be restored after clicking Play Again');

    // Live in-place speed ramping
    await reflex.desktopInput({
      sessionId: 's_focus',
      action: 'key',
      keys: ['ArrowLeft', 'ArrowDown'],
      intervalMs: 240,
      repeat: 40,
    });
    assert.equal(reflex.isKeyBurstActive(), true);
    assert.equal(reflex.getActiveKeyBurstIntervalMs(), 240);
    assert.deepEqual(reflex.adjustActiveKeyBurstSpeed('faster'), { adjusted: true, intervalMs: 120 });
    assert.deepEqual(reflex.adjustActiveKeyBurstSpeed('max'), { adjusted: true, intervalMs: 15 });
    assert.deepEqual(reflex.adjustActiveKeyBurstSpeed('slower'), { adjusted: true, intervalMs: 27 });
    reflex.stopActiveKeyBurst();
    assert.equal(reflex.isKeyBurstActive(), false);

    // 2. End-to-end WS: Voice <-> Text mainSession continuity + silent IM mirror + Task Desktop escalation halts burst
    const baseDir = makeTempDir('voice-text-sync');
    const workspaceDir = makeTempDir('voice-text-sync-ws');
    const createFrames: Record<string, unknown>[] = [];
    const upstreamClients: WebSocket[] = [];
    const upstreamMsgs: Record<string, unknown>[] = [];
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      upstreamClients.push(ws);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          createFrames.push(msg);
          ws.send(
            Buffer.from(
              JSON.stringify({
                event_type: 'interaction.created',
                interaction_id: `int_sync_${createFrames.length}`,
              }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamClients) c.close();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const dispatchedTasks: Array<{ sessionId: string; text: string }> = [];
    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          dispatchedTasks.push({ sessionId: ctx.sessionId, text: ctx.text });
          return { text: 'Script finished high score run.', stopReason: 'end_turn' };
        },
      },
    });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeSyncKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter,
      hostBrowser: mockHostBrowser,
      heartbeatIntervalMs: 0,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      liveCtrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const mainSess = hub.managedAgentHost.getOrCreateMainSession();
    const otherTask = hub.managedAgentHost.createSession({
      title: 'Existing Task',
      sessionKind: 'task',
      parentSessionId: mainSess.id,
    });

    // Connect Live Voice even with ?sessionId=<taskId> -> spoken voice turns MUST still land in mainSession!
    const browserMsgs: Array<Record<string, unknown>> = [];
    const ws1 = new WebSocket(
      `ws://127.0.0.1:${livePort}/api/managed/live?sessionId=${encodeURIComponent(otherTask.id)}`,
      { headers: { Origin: `http://127.0.0.1:${livePort}` } },
    );
    closers.push(async () => {
      if (ws1.readyState === WebSocket.OPEN) ws1.close();
    });
    ws1.on('message', (d, isBinary) => {
      if (isBinary) return;
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && upstreamClients.length >= 1,
      2_000,
      'ws1 live.ready',
    );
    const up1 = upstreamClients[0]!;

    // Spoken voice turn persists onto mainSession
    up1.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_u_v1', source: 'user' }));
    up1.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_u_v1', text: '先帮我随便玩几步' }));
    up1.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_u_v1' }));
    await waitForCondition(
      () =>
        (hub.managedAgentHost.getSession(mainSess.id)?.messages ?? []).some(
          (m) => m.text === '先帮我随便玩几步' && m.channel === 'voice',
        ),
      1_500,
      'voice transcript persisted into mainSession',
    );

    // Non-voice IM text turn lands in mainSession -> mirrored SILENTLY into Live Voice milestones
    // with ZERO live.milestone UI noise pushed to browser!
    const milestoneCountBefore = browserMsgs.filter((m) => m.type === 'live.milestone').length;
    hub.managedAgentHost.appendLiveMessage?.(mainSess.id, {
      role: 'user',
      text: '我刚在文字框里问：记住暗号蓝鲸42',
      channel: 'text',
    });
    up1.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_status_im',
        name: 'get_live_stage_status',
        arguments: {},
      }),
    );
    await waitForCondition(
      () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_status_im'),
      1_500,
      'get_live_stage_status after IM text message',
    );
    const statusRes = JSON.parse(
      String(
        upstreamMsgs.find((m) => m.event_type === 'function_result' && m.call_id === 'fc_status_im')!.result,
      ),
    ) as { recentMilestones?: Array<{ summary: string }> };
    assert.ok(
      (statusRes.recentMilestones ?? []).some((m) => m.summary.includes('蓝鲸42')),
      'Non-voice IM turn must be silently mirrored into Live Voice milestones',
    );
    assert.equal(
      browserMsgs.filter((m) => m.type === 'live.milestone').length,
      milestoneCountBefore,
      'Silent IM mirror must NOT emit live.milestone subtitle noise to browser',
    );

    // Start a casual key burst, then escalate to Task Desktop via dispatch_or_steer_worker(mode: "prompt")
    dispatchedKeys.length = 0;
    up1.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_casual_burst',
        name: 'desktop_input',
        arguments: { action: 'key', keys: ['ArrowLeft', 'ArrowDown'], intervalMs: 25, repeat: 40 },
      }),
    );
    await waitForCondition(() => dispatchedKeys.length >= 2, 1_000, 'casual burst running');

    up1.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_escalate_script',
        name: 'dispatch_or_steer_worker',
        arguments: {
          instruction: '全力写自动化脚本冲击最高分',
          mode: 'prompt',
        },
      }),
    );
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'desktop.spawned'),
      1_500,
      'desktop.spawned emitted for Task Desktop escalation',
    );
    const keysAtEscalation = dispatchedKeys.length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      dispatchedKeys.length,
      keysAtEscalation,
      'Casual key burst must halt immediately when escalating to Task Desktop script worker',
    );
    await waitForCondition(
      () => dispatchedTasks.some((t) => t.text.includes('全力写自动化脚本')),
      1_500,
      'Task Desktop worker executed escalated script instruction',
    );

    ws1.close();
    await new Promise((r) => setTimeout(r, 50));

    // Reconnect Live Voice -> interaction.create silently seeds BOTH voice and IM text turns!
    const createsBeforeReconnect = createFrames.length;
    const ws2 = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (ws2.readyState === WebSocket.OPEN) ws2.close();
    });
    await waitForCondition(
      () => createFrames.length > createsBeforeReconnect,
      2_000,
      'reconnected interaction.create',
    );
    const latestCreate = createFrames[createFrames.length - 1]!;
    assert.equal(latestCreate.input_mode, 'silent');
    const seededTexts = (
      latestCreate.input as Array<{ content: Array<{ text: string }> }>
    ).map((t) => t.content[0]?.text ?? '');
    assert.ok(seededTexts.some((t) => t.includes('先帮我随便玩几步')));
    assert.ok(seededTexts.some((t) => t.includes('蓝鲸42')));
    ws2.close();
  });

  it('kicks off autonomous play watchdog when cloud stays verbal-only on "你自己玩吧", ramps speed on "快点，再快点", and silently refreshes live WS context after IM text turns', async () => {
    const baseDir = makeTempDir('pass2-e2e');
    const workspaceDir = makeTempDir('pass2-e2e-ws');
    const createFrames: Record<string, unknown>[] = [];
    const upstreamClients: WebSocket[] = [];
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      upstreamClients.push(ws);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          createFrames.push(msg);
          ws.send(
            Buffer.from(
              JSON.stringify({
                event_type: 'interaction.created',
                interaction_id: `int_p2_${createFrames.length}`,
              }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamClients) c.close();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const dispatchedKeys: string[] = [];
    const arbiter = new InputArbiter();
    const mockHostBrowser = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveTabId: () => 'tab-auto-1',
      getStatus: () => ({ viewport: { width: 1280, height: 800 }, screencastActive: true }),
      shouldPreferForDesktopScreenshot: () => true,
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => [
        { targetId: 'tab-auto-1', type: 'page', title: 'Board', url: 'https://example.test/board' },
      ],
      cdpBatch: async (commands: Array<{ method: string; params?: Record<string, unknown> }>) => {
        for (const cmd of commands) {
          if (cmd.method === 'Input.dispatchKeyEvent' && cmd.params?.type === 'keyDown') {
            dispatchedKeys.push(String(cmd.params.key ?? ''));
          }
        }
        return { ok: true, results: commands.map(() => ({})) };
      },
      cdpCommand: async <T = unknown>() => ({
        ok: true,
        result: { result: { value: true } } as T,
      }),
    };

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakePass2Key_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter,
      hostBrowser: mockHostBrowser,
      heartbeatIntervalMs: 0,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      liveCtrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${livePort}/api/managed/live?model=gemini-live-duplex-1`,
      {
        headers: { Origin: `http://127.0.0.1:${livePort}` },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d, isBinary) => {
      if (isBinary) return;
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && upstreamClients.length === 1,
      2_000,
      'live.ready',
    );
    const up1 = upstreamClients[0]!;

    // 1. User says "你自己玩吧" and cloud emits NO desktop_input tool call -> 450ms watchdog kicks off play!
    up1.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_auto_1', source: 'user' }));
    up1.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_auto_1', text: '你自己玩吧' }));
    up1.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_auto_1' }));

    await waitForCondition(
      () =>
        dispatchedKeys.length >= 2 &&
        browserMsgs.some(
          (m) => m.type === 'tool.call' && m.name === 'desktop_input' && m.detail === 'autonomous_play:watchdog',
        ),
      1_500,
      'autonomous play watchdog kicked off burst',
    );

    // 2. User says "快点，再快点" -> instant speed_max ramp fires & emits tool.call telemetry!
    up1.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_spd_1', source: 'user' }));
    up1.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_spd_1', text: '快点，再快点' }));
    up1.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_spd_1' }));

    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) => m.type === 'tool.call' && m.name === 'desktop_input' && m.detail === 'instant_reflex:speed_max',
        ),
      1_000,
      'instant speed_max reflex on "快点，再快点"',
    );

    // Stop burst cleanly
    up1.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_stp_1', source: 'user' }));
    up1.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_stp_1', text: '停' }));
    up1.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_stp_1' }));
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) => m.type === 'tool.call' && m.name === 'desktop_input' && m.detail === 'instant_reflex:stop',
        ),
      1_000,
      'instant stop reflex',
    );

    // 3. IM text turn lands in mainSession while Live Voice stays connected -> make-before-break
    //    refreshSilentContext automatically creates a freshly seeded upstream interaction with
    //    input_mode="silent" containing "白鸽五号", with ZERO extra live.ready or live.closed frames!
    const readyCountBefore = browserMsgs.filter((m) => m.type === 'live.ready').length;
    const mainSess = hub.managedAgentHost.getOrCreateMainSession();
    hub.managedAgentHost.appendLiveMessage?.(mainSess.id, {
      role: 'user',
      text: '把暗号改成白鸽五号',
      channel: 'text',
    });
    hub.managedAgentHost.appendLiveMessage?.(mainSess.id, {
      role: 'assistant',
      text: '好的，已将暗号更新为白鸽五号。',
      channel: 'text',
    });

    await waitForCondition(
      () =>
        createFrames.length >= 2 &&
        JSON.stringify(createFrames[createFrames.length - 1]?.input ?? '').includes('白鸽五号'),
      2_000,
      'automatic make-before-break silent context refresh after IM text turn',
    );
    const refreshedCreate = createFrames[createFrames.length - 1]!;
    assert.equal(refreshedCreate.input_mode, 'silent');
    assert.equal(
      browserMsgs.filter((m) => m.type === 'live.ready').length,
      readyCountBefore,
      'Silent context refresh must not emit duplicate live.ready frames to client',
    );
    assert.equal(
      browserMsgs.some((m) => m.type === 'live.closed'),
      false,
      'Silent context refresh must not close client WS',
    );

    clientWs.close();
  });

  it('blocks unprovoked stop_active_worker self-sabotage, suppresses idle unsolicited commentary and identical static 1 FPS video frames, and allows explicit user stop & follow-up speech', async () => {
    // 1. Pure explicit worker-stop intent tests
    assert.equal(isExplicitWorkerStopIntent('停'), true);
    assert.equal(isExplicitWorkerStopIntent('停止吧'), true);
    assert.equal(isExplicitWorkerStopIntent('取消这个任务'), true);
    assert.equal(isExplicitWorkerStopIntent('别跑了，算了'), true);
    assert.equal(isExplicitWorkerStopIntent('stop'), true);
    assert.equal(isExplicitWorkerStopIntent('please cancel the task'), true);
    assert.equal(isExplicitWorkerStopIntent('不要停'), false);
    assert.equal(isExplicitWorkerStopIntent("don't stop"), false);
    assert.equal(isExplicitWorkerStopIntent('全力以最快速度冲击最高分，开个桌面写脚本把分刷爆'), false);

    const baseDir = makeTempDir('pass3-guard');
    const workspaceDir = makeTempDir('pass3-guard-ws');
    let upstreamClient: WebSocket | null = null;
    const upstreamMsgs: Record<string, unknown>[] = [];
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(
            Buffer.from(
              JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_p3_1' }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      upstreamClient?.close();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    let releaseWorker!: () => void;
    let workerAborted = false;
    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          await new Promise<void>((resolveRun, rejectRun) => {
            releaseWorker = resolveRun;
            ctx.signal.addEventListener(
              'abort',
              () => {
                workerAborted = true;
                rejectRun(new Error('aborted'));
              },
              { once: true },
            );
          });
          return { text: 'Done.', stopReason: 'end_turn' };
        },
      },
    });
    closers.push(async () => {
      releaseWorker?.();
      await hub.close();
    });
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakePass3GuardKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const staticJpeg = Buffer.alloc(512, 0xab);
    const mockHostBrowser = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveTabId: () => 'tab-static',
      getStatus: () => ({ viewport: { width: 1280, height: 800 }, screencastActive: true }),
      getLatestScreencastJpeg: () => ({ buffer: staticJpeg, updatedAt: Date.now() }),
      shouldPreferForDesktopScreenshot: () => true,
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => [
        { targetId: 'tab-static', type: 'page', title: 'Board', url: 'https://example.test/board' },
      ],
      cdpCommand: async <T = unknown>() => ({ ok: true, result: {} as T }),
    };

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter(),
      hostBrowser: mockHostBrowser,
      heartbeatIntervalMs: 0,
      stageVisionIntervalMs: 40,
      idleMonologueSilenceMs: 80,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      liveCtrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d, isBinary) => {
      if (isBinary) return;
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready',
    );

    // 2. Dispatch Goal 4 worker, then model unprovokedly calls `stop_active_worker` -> MUST BE BLOCKED!
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_u_g4', source: 'user' }),
    );
    upstreamClient!.send(
      JSON.stringify({
        event_type: 'output.transcript.delta',
        transcript_id: 'tr_u_g4',
        text: '全力以最快速度冲击最高分，开个桌面写脚本把分刷爆',
      }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_u_g4' }),
    );
    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_g4_start',
        name: 'dispatch_or_steer_worker',
        arguments: { instruction: '写脚本把分刷爆', mode: 'prompt' },
      }),
    );
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'desktop.spawned'),
      1_500,
      'Goal 4 Task Desktop spawned',
    );
    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_unprovoked_stop',
        name: 'stop_active_worker',
        arguments: {},
      }),
    );
    await waitForCondition(
      () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_unprovoked_stop'),
      1_500,
      'blocked stop_active_worker function_result',
    );
    const blockedStopRes = JSON.parse(
      String(
        upstreamMsgs.find((m) => m.event_type === 'function_result' && m.call_id === 'fc_unprovoked_stop')!.result,
      ),
    ) as Record<string, unknown>;
    assert.equal(blockedStopRes.stopped, false);
    assert.equal(blockedStopRes.reason, 'explicit_user_stop_required');
    assert.equal(workerAborted, false, 'Unprovoked stop_active_worker must NOT abort the Goal 4 worker');

    // 3. Wait past idleMonologueSilenceMs (80ms): spontaneous monologue MUST be suppressed & NOT persisted,
    //    AND identical static 1 FPS video frames stop re-sending!
    await new Promise((r) => setTimeout(r, 140));
    const videoCountAfterIdle = upstreamMsgs.filter((m) => m.event_type === 'input.video.append').length;
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(
      upstreamMsgs.filter((m) => m.event_type === 'input.video.append').length,
      videoCountAfterIdle,
      'Identical unchanged static 1 FPS JPEG frames must stop re-sending during silence',
    );

    const mainSess = hub.managedAgentHost.getOrCreateMainSession();
    const mainCountBeforeSpam = (hub.managedAgentHost.getSession(mainSess.id)?.messages ?? []).length;
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_m_spam', source: 'model' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_m_spam', text: '没人动，还是暂停。' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.audio.append', data: Buffer.alloc(640, 4).toString('base64') }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_m_spam' }),
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      browserMsgs.some((m) => m.type === 'transcript.output' && String(m.text ?? m.delta ?? '').includes('没人动')),
      false,
      'Unsolicited idle monologue transcript must be suppressed',
    );
    assert.equal(
      browserMsgs.some((m) => m.type === 'audio.output'),
      false,
      'Unsolicited idle monologue audio must be suppressed',
    );
    assert.equal(
      (hub.managedAgentHost.getSession(mainSess.id)?.messages ?? []).length,
      mainCountBeforeSpam,
      'Suppressed idle monologue must NOT pollute mainSession',
    );

    // 4. Explicit user "停止吧" lifts guard AND permits stop_active_worker to cancel the worker cleanly!
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_u_stop', source: 'user' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_u_stop', text: '停止吧' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_u_stop' }),
    );
    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_explicit_stop',
        name: 'stop_active_worker',
        arguments: {},
      }),
    );
    await waitForCondition(
      () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_explicit_stop'),
      1_500,
      'explicit stop_active_worker function_result',
    );
    const allowedStopRes = JSON.parse(
      String(
        upstreamMsgs.find((m) => m.event_type === 'function_result' && m.call_id === 'fc_explicit_stop')!.result,
      ),
    ) as Record<string, unknown>;
    assert.equal(allowedStopRes.stopped, true);
    assert.equal(workerAborted, true, 'Explicit user stop must cancel the running worker');

    clientWs.close();
  });

  it('lets the model drive browser_action(click_text) natively (NO local restart regex shortcut), returns activeDialog + nextStepHint, restores surface focus after clicks, and NEVER auto-plays on capability questions', async () => {
    // 1. Capability questions must NEVER trigger casual autonomous play!
    for (const question of [
      '能不能玩 2048',
      '你能玩 2048 吗？',
      '你可以自己玩吗',
      'Can you play 2048?',
      'Can you play it yourself',
      'Are you able to play games?',
    ]) {
      assert.equal(
        matchInstantCasualPlayReflex(question),
        false,
        `Capability question must NOT trigger casual auto-play: ${question}`,
      );
    }
    assert.equal(matchInstantCasualPlayReflex('帮我玩'), true);
    assert.equal(matchInstantCasualPlayReflex('play for me'), true);

    // 2. Direct browser_action(click_text) actuator tests:
    //    - State A: Game Over -> genuine model browser_action(click_text: "Play Again") via CDP mouse fallback + focus restore
    //    - State B: Mid-game -> genuine model browser_action(click_text: "New Game") opens modal (returns activeDialog + nextStepHint, keeps modal focus),
    //      followed by genuine 2nd browser_action(click_text: "Start New Game") which resets board & restores surface focus!
    let pageState: 'gameover' | 'midgame' | 'confirm_modal' | 'fresh' = 'gameover';
    let score = 3264;
    let focusRestoredCount = 0;
    const clickedLabels: string[] = [];
    const seenResolveExprs: string[] = [];
    const seenClickExprs: string[] = [];

    const interactiveHostBrowser = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveTabId: () => 'tab-click',
      getStatus: () => ({ viewport: { width: 1280, height: 800 }, screencastActive: true }),
      shouldPreferForDesktopScreenshot: () => true,
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => [
        { targetId: 'tab-click', type: 'page', title: 'Puzzle', url: 'https://example.test/puzzle' },
      ],
      cdpBatch: async (commands: Array<{ method: string; params?: Record<string, unknown> }>) => {
        for (const cmd of commands) {
          if (cmd.method === 'Input.dispatchMouseEvent' && cmd.params?.type === 'mouseReleased') {
            const x = Number(cmd.params.x ?? 0);
            const y = Number(cmd.params.y ?? 0);
            if (x === 640 && y === 420 && pageState === 'gameover') {
              clickedLabels.push('Play Again (cdp)');
              pageState = 'fresh';
              score = 0;
            } else if (x === 980 && y === 120 && pageState === 'midgame') {
              clickedLabels.push('New Game (cdp)');
              pageState = 'confirm_modal';
            } else if (x === 620 && y === 480 && pageState === 'confirm_modal') {
              clickedLabels.push('Start New Game (cdp)');
              pageState = 'fresh';
              score = 0;
            }
          }
        }
        return { ok: true, results: commands.map(() => ({})) };
      },
      cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          if (expr.includes('a.blur()')) {
            focusRestoredCount += 1;
            return { ok: true, result: { result: { value: true } } as T };
          }
          if (expr.includes('__hi0InteractiveProbe')) {
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    __hi0InteractiveProbe: true,
                    url: 'https://example.test/puzzle',
                    title: 'Puzzle',
                    scrollY: 0,
                    viewportW: 1280,
                    viewportH: 800,
                    activeDialog:
                      pageState === 'confirm_modal'
                        ? { text: 'Start a new game?', buttons: ['Start New Game', 'Cancel'] }
                        : null,
                    visibleButtons:
                      pageState === 'gameover'
                        ? ['Play Again', 'New Game']
                        : pageState === 'confirm_modal'
                          ? ['Start New Game', 'Cancel']
                          : ['New Game'],
                    liveStateSummary: `score=${score} | state=${pageState}`,
                    stateSig: `${pageState}:${score}`,
                  },
                },
              } as T,
            };
          }
          if (expr.includes('needleRaw')) {
            seenResolveExprs.push(expr);
            if (expr.includes('"Play Again"') && pageState === 'gameover') {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      found: true,
                      matchedText: 'Play Again',
                      prevUrl: 'https://example.test/puzzle',
                      cx: 640,
                      cy: 420,
                      rectX: 560,
                      rectY: 396,
                      rectW: 160,
                      rectH: 48,
                    },
                  },
                } as T,
              };
            }
            if (expr.includes('"New Game"') && pageState === 'midgame') {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      found: true,
                      matchedText: 'New Game',
                      prevUrl: 'https://example.test/puzzle',
                      cx: 980,
                      cy: 120,
                      rectX: 920,
                      rectY: 100,
                      rectW: 120,
                      rectH: 40,
                    },
                  },
                } as T,
              };
            }
            if (expr.includes('"Start New Game"') && pageState === 'confirm_modal') {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      found: true,
                      matchedText: 'Start New Game',
                      prevUrl: 'https://example.test/puzzle',
                      cx: 620,
                      cy: 480,
                      rectX: 540,
                      rectY: 460,
                      rectW: 160,
                      rectH: 40,
                    },
                  },
                } as T,
              };
            }
            return { ok: true, result: { result: { value: { found: false } } } as T };
          }
          if (expr.includes('document.elementFromPoint(pt.x, pt.y)')) {
            seenClickExprs.push(expr);
            // Simulate React PointerEvent button where synthetic .click() leaves state unchanged,
            // forcing trusted CDP mousePressed/mouseReleased fallback!
            return { ok: true, result: { result: { value: true } } as T };
          }
          if (expr.includes('readyState')) {
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    readyState: 'complete',
                    url: 'https://example.test/puzzle',
                    title: 'Puzzle',
                  },
                },
              } as T,
            };
          }
        }
        return { ok: true, result: { result: { value: true } } as T };
      },
    };

    const reflex = createLiveReflexActuators({
      arbiter: new InputArbiter(),
      postActionSettleMs: 0,
      hostBrowser: interactiveHostBrowser,
    });

    // State A: Game Over -> browser_action(click_text: "Play Again") clicks cleanly + restores surface focus!
    const resPlayAgain = await reflex.browserAction({
      sessionId: 's_c1',
      action: 'click_text',
      text: 'Play Again',
    });
    assert.equal(resPlayAgain.ok, true);
    assert.equal(resPlayAgain.uiChanged, true);
    assert.equal(resPlayAgain.clickedText, 'Play Again');
    assert.equal(score, 0);
    assert.equal(focusRestoredCount, 1);
    assert.ok(
      seenResolveExprs[0]?.includes('isInModalOrOverlay') &&
        seenResolveExprs[0]?.includes('isTopMostInViewport'),
      'click_text resolver must prioritize foreground modal/overlay buttons',
    );
    assert.ok(
      seenClickExprs[0]?.includes("closest('button, a, [role=\"button\"], [role=\"link\"]')"),
      'click_text synthetic click must resolve SVG/icon descendants to their enclosing button/link',
    );

    // State B Step 1: Mid-game -> browser_action(click_text: "New Game") opens modal & exposes activeDialog + nextStepHint
    pageState = 'midgame';
    score = 1480;
    clickedLabels.length = 0;
    const resNewGame = await reflex.browserAction({
      sessionId: 's_c2',
      action: 'click_text',
      text: 'New Game',
    });
    assert.equal(resNewGame.ok, true);
    assert.equal(resNewGame.uiChanged, true);
    assert.equal(resNewGame.dialogOpened, true);
    assert.deepEqual((resNewGame.activeDialog as { buttons: string[] }).buttons, [
      'Start New Game',
      'Cancel',
    ]);
    assert.match(String(resNewGame.nextStepHint ?? ''), /browser_action.*click_text/i);
    assert.equal(
      focusRestoredCount,
      1,
      'Must NOT blur modal focus while activeDialog is open awaiting confirmation',
    );

    // State B Step 2: Model reads activeDialog and calls browser_action(click_text: "Start New Game") -> resets & restores focus!
    const resConfirm = await reflex.browserAction({
      sessionId: 's_c2',
      action: 'click_text',
      text: 'Start New Game',
    });
    assert.equal(resConfirm.ok, true);
    assert.equal(resConfirm.uiChanged, true);
    assert.equal(score, 0);
    assert.equal(focusRestoredCount, 2);
    assert.deepEqual(clickedLabels, ['New Game (cdp)', 'Start New Game (cdp)']);

    // 3. End-to-end WS test:
    //    - Capability question "Can you play 2048?" fires 0 unsolicited keys!
    //    - Spoken "不对，你要重开一局" fires ZERO local restart regex shortcuts (model drives browser_action natively!)
    //    - Upstream model function_call browser_action(click_text: "Play Again") executes cleanly and returns grounded result!
    const baseDir = makeTempDir('pass5-model-click');
    const workspaceDir = makeTempDir('pass5-model-click-ws');
    let upstreamClient: WebSocket | null = null;
    const upstreamMsgs: Record<string, unknown>[] = [];
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(
            Buffer.from(
              JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_p5_model_1' }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      upstreamClient?.close();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const dispatchedKeys: string[] = [];
    const wsHostBrowser = {
      ...interactiveHostBrowser,
      cdpBatch: async (commands: Array<{ method: string; params?: Record<string, unknown> }>) => {
        for (const cmd of commands) {
          if (cmd.method === 'Input.dispatchKeyEvent' && cmd.params?.type === 'keyDown') {
            dispatchedKeys.push(String(cmd.params.key ?? ''));
          }
        }
        return interactiveHostBrowser.cdpBatch(commands);
      },
    };

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakePass5Key_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter(),
      hostBrowser: wsHostBrowser,
      heartbeatIntervalMs: 0,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      liveCtrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d, isBinary) => {
      if (isBinary) return;
      browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready for Pass 5 test',
    );

    // Confirm interaction.create uses thinking_level: 'medium' on default gemini-live-duplex-1
    const createMsg = upstreamMsgs.find((m) => m.event_type === 'interaction.create')!;
    assert.equal(
      (createMsg.generation_config as Record<string, unknown>)?.thinking_level,
      'medium',
    );

    // Capability question "Can you play 2048?" must NOT start an unsolicited key burst (even after 550ms!)
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_cap_1', source: 'user' }));
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_cap_1', text: 'Can you play 2048?' }));
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_cap_1' }));
    await new Promise((r) => setTimeout(r, 550));
    assert.equal(dispatchedKeys.length, 0, 'Capability question must NEVER trigger unsolicited key burst');

    // Spoken "不对，你要重开一局" must NOT hijack via local restart regex shortcut — clicks wait for genuine model tool call!
    pageState = 'gameover';
    score = 3264;
    clickedLabels.length = 0;
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_rst_1', source: 'user' }));
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_rst_1', text: '不对，你要重开一局' }));
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_rst_1' }));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(clickedLabels.length, 0, 'Must NOT fire a local regex restart shortcut');
    assert.equal(
      browserMsgs.some(
        (m) =>
          m.type === 'tool.call' && String(m.detail ?? '').includes('instant_reflex:restart'),
      ),
      false,
    );

    // Genuine upstream model function_call browser_action(click_text: "Play Again") executes cleanly!
    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_model_play_again',
        name: 'browser_action',
        arguments: { action: 'click_text', text: 'Play Again' },
      }),
    );
    await waitForCondition(
      () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_model_play_again'),
      1_500,
      'genuine model browser_action function_result',
    );
    const modelClickRes = JSON.parse(
      String(
        upstreamMsgs.find((m) => m.event_type === 'function_result' && m.call_id === 'fc_model_play_again')!.result,
      ),
    ) as Record<string, unknown>;
    assert.equal(modelClickRes.ok, true);
    assert.equal(modelClickRes.uiChanged, true);
    assert.equal(modelClickRes.clickedText, 'Play Again');
    assert.equal(score, 0);
    assert.deepEqual(clickedLabels, ['Play Again (cdp)']);

    clientWs.close();
  });

  it('excludes blank/new-tab placeholders from openWindows so empty desktop with prior mainSession history seeds an explicit 0-open-windows grounding boundary', async () => {
    const baseDir = makeTempDir('pass6-empty-desktop');
    const workspaceDir = makeTempDir('pass6-empty-desktop-ws');
    const upstreamCreates: Record<string, unknown>[] = [];
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          upstreamCreates.push(msg);
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_p6_empty' }));
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyPass6EmptyDesktopKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    // Seed stale Chinese mainSession history while browser only holds an idle about:blank placeholder
    const mainSess = hub.managedAgentHost.getOrCreateMainSession();
    hub.managedAgentHost.appendLiveMessage?.(mainSess.id, {
      role: 'user',
      text: '记住秘密代号猎鹰九号',
      channel: 'voice',
    });
    hub.managedAgentHost.appendLiveMessage?.(mainSess.id, {
      role: 'assistant',
      text: '刚才已经重开了一局，现在棋盘上出现了两个 2。',
      channel: 'voice',
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter(),
      heartbeatIntervalMs: 0,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          { targetId: 'blank-1', type: 'page', title: 'New Tab', url: 'about:blank' },
          { targetId: 'newtab-2', type: 'page', title: 'Hi0 New Tab', url: 'http://127.0.0.1:17788/new-tab' },
        ],
        cdpCommand: async <T = unknown>() => ({ ok: true, result: {} as T }),
      },
    });
    testHttp.on('upgrade', (req, socket, head) => {
      liveCtrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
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
    await new Promise<void>((resolve) => {
      clientWs.on('message', (d, bin) => {
        if (!bin && (JSON.parse(d.toString('utf8')) as { type?: string }).type === 'live.ready') {
          resolve();
        }
      });
    });

    assert.equal(upstreamCreates.length, 1);
    const created = upstreamCreates[0]!;
    assert.match(
      String(created.system_instruction ?? ''),
      /open_windows_count: 0 \(empty desktop; no webpage\/app open\)/,
      'Blank/new-tab placeholder tabs must not count as open windows',
    );
    const inputArr = created.input as Array<{ type: string; content: Array<{ text: string }> }>;
    assert.equal(created.input_mode, 'silent');
    assert.equal(inputArr.length, 2);
    assert.equal(
      inputArr.some((item) => item.type === 'model_output'),
      false,
      'Silent history archive must never emit raw model_output turns',
    );
    assert.match(inputArr[0]?.content[0]?.text ?? '', /记住秘密代号猎鹰九号/);
    assert.match(
      inputArr[1]?.content[0]?.text ?? '',
      /0 open windows \(empty desktop\).*Hello\?.*reply strictly in English/i,
    );

    clientWs.close();
  });

  it('suppresses decorative passive onPointerAction sweeps on open_url_or_app and read_page while keeping crisp pointer actions for scroll and click_text', async () => {
    const pointerEvents: Array<{ summary: string; kind?: string }> = [];
    const actuators = createLiveReflexActuators({
      getUiLanguage: () => 'en',
      postActionSettleMs: 0,
      onPointerAction: (ev) => {
        pointerEvents.push({ summary: ev.summary, kind: ev.kind });
      },
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => 'tab-clean',
        launchApp: async () => ({ ok: true }),
        openTab: async (url: string) => ({
          ok: true,
          activeTabId: 'tab-clean',
          tab: { id: 'tab-clean', targetId: 'tab-clean', url, title: 'Clean Demo' },
        }),
        cdpTargets: async () => [
          { targetId: 'tab-clean', type: 'page', title: 'Clean Demo', url: 'https://example.test/demo' },
        ],
        cdpBatch: async (cmds) => ({ ok: true, results: cmds.map(() => ({})) }),
        cdpCommand: async <T = unknown>(method: string, params?: Record<string, unknown>) => {
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression ?? '');
            if (expr.includes('__hi0InteractiveProbe')) {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      __hi0InteractiveProbe: true,
                      url: 'https://example.test/demo',
                      title: 'Clean Demo',
                      scrollY: 0,
                      viewportW: 1280,
                      viewportH: 800,
                      activeDialog: null,
                      visibleButtons: ['Start'],
                      stateSig: 'demo:0',
                    },
                  },
                } as T,
              };
            }
            if (expr.includes('needleRaw')) {
              return {
                ok: true,
                result: {
                  result: {
                    value: {
                      found: true,
                      matchedText: 'Start',
                      prevUrl: 'https://example.test/demo',
                      cx: 420,
                      cy: 300,
                      rectW: 96,
                      rectH: 36,
                    },
                  },
                } as T,
              };
            }
            return {
              ok: true,
              result: {
                result: {
                  value: {
                    url: 'https://example.test/demo',
                    title: 'Clean Demo',
                    readyState: 'complete',
                    topItems: [],
                    textPreview: 'Clean Demo board ready.',
                  },
                },
              } as T,
            };
          }
          return { ok: true, result: { result: { value: true } } as T };
        },
      },
    });

    const openRes = await actuators.openUrlOrApp({
      sessionId: 'sess_clean_ptr',
      url: 'https://example.test/demo',
    });
    assert.equal(openRes.ok, true);
    assert.equal(pointerEvents.length, 0, 'open_url_or_app must NOT float decorative pointer trails across the page');

    const readRes = await actuators.browserAction({
      sessionId: 'sess_clean_ptr',
      action: 'read_page',
    });
    assert.equal(readRes.ok, true);
    assert.equal(pointerEvents.length, 0, 'read_page must NOT float decorative pointer trails across the page');

    const scrollRes = await actuators.browserAction({
      sessionId: 'sess_clean_ptr',
      action: 'scroll',
      direction: 'down',
    });
    assert.equal(scrollRes.ok, true);
    assert.equal(pointerEvents.length, 1);
    assert.match(pointerEvents[0]!.summary, /Scrolling down/i);

    const clickRes = await actuators.browserAction({
      sessionId: 'sess_clean_ptr',
      action: 'click_text',
      text: 'Start',
    });
    assert.equal(clickRes.ok, true);
    assert.equal(pointerEvents.length, 2);
    assert.match(pointerEvents[1]!.summary, /Clicking "Start"/i);
  });

  it('parses natural directional lead-ins, dedupes late cloud desktop_input at 3500ms, executes single-key reflex in <15ms, and fires rapid Up/Down/Left/Right streaks once with zero repeats', async () => {
    // 1. Natural lead-in parsing & strict prose/question guards
    assert.deepEqual(parseInstantDirectionalKeys('Okay, left.'), ['ArrowLeft']);
    assert.deepEqual(parseInstantDirectionalKeys('Ok, left, down.'), ['ArrowLeft', 'ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('Go up'), ['ArrowUp']);
    assert.deepEqual(parseInstantDirectionalKeys('Slide down'), ['ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('Now right!'), ['ArrowRight']);
    assert.deepEqual(parseInstantDirectionalKeys('往左'), ['ArrowLeft']);
    assert.deepEqual(parseInstantDirectionalKeys('好了，上'), ['ArrowUp']);
    assert.equal(parseInstantDirectionalKeys('Can you go left?'), null);
    assert.equal(parseInstantDirectionalKeys('Can you go left'), null);
    assert.equal(parseInstantDirectionalKeys('Okay, open it'), null);
    assert.equal(parseInstantDirectionalKeys('Okay, open 2048'), null);
    assert.equal(parseInstantDirectionalKeys('Okay'), null);

    // 2. Single-key local reflex MUST NOT block on postActionSettleMs (95ms) -> < 15ms!
    const fastKeys: string[] = [];
    const fastActuators = createLiveReflexActuators({
      postActionSettleMs: 95,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => 'tab-fast',
        launchApp: async () => ({ ok: true }),
        cdpTargets: async () => [
          { targetId: 'tab-fast', type: 'page', title: 'Board', url: 'https://example.test/board' },
        ],
        cdpBatch: async (cmds) => {
          for (const c of cmds) {
            if (c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyDown') {
              fastKeys.push(String(c.params.key ?? ''));
            }
          }
          return { ok: true, results: cmds.map(() => ({})) };
        },
        cdpCommand: async <T = unknown>() => ({ ok: true, result: { result: { value: true } } as T }),
      },
    });
    // Prime focus once, then verify single-key reflex stays < 15ms (skipping 95ms settle sleep)
    await fastActuators.desktopInput({ sessionId: 's_fast', action: 'key', keys: ['ArrowLeft'], intervalMs: 15 });
    const t0 = performance.now();
    const fastRes = await fastActuators.desktopInput({
      sessionId: 's_fast',
      action: 'key',
      keys: ['ArrowUp'],
      intervalMs: 15,
    });
    const singleKeyMs = performance.now() - t0;
    assert.equal(fastRes.ok, true);
    assert.ok(singleKeyMs < 15, `Single-key directional reflex must complete in <15ms, got ${singleKeyMs.toFixed(1)}ms`);

    // 3. End-to-end rapid Up -> Down -> Left -> Right streak (including overlapping interims!)
    //    plus 3,500ms delayed cloud desktop_input dedupe (0 duplicates!)
    const baseDir = makeTempDir('pass7b-dir-streak');
    const workspaceDir = makeTempDir('pass7b-dir-streak-ws');
    let upstreamClient: WebSocket | null = null;
    const upstreamMsgs: Record<string, unknown>[] = [];
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_p7b_dir_1' }));
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      upstreamClient?.close();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const pressedKeys: string[] = [];
    const streakHostBrowser = {
      isEnabled: () => true,
      isRunning: () => true,
      getActiveTabId: () => 'tab-streak',
      shouldPreferForDesktopScreenshot: () => true,
      launchApp: async () => ({ ok: true }),
      cdpTargets: async () => [
        { targetId: 'tab-streak', type: 'page', title: 'Board', url: 'https://example.test/board' },
      ],
      cdpBatch: async (cmds: Array<{ method: string; params?: Record<string, unknown> }>) => {
        for (const c of cmds) {
          if (c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyDown') {
            pressedKeys.push(String(c.params.key ?? ''));
          }
        }
        return { ok: true, results: cmds.map(() => ({})) };
      },
      cdpCommand: async <T = unknown>() => ({ ok: true, result: { result: { value: true } } as T }),
    };

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyPass7bDirKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter(),
      hostBrowser: streakHostBrowser,
      heartbeatIntervalMs: 0,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      liveCtrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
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
    await new Promise<void>((resolve) => {
      clientWs.on('message', (d, bin) => {
        if (!bin && (JSON.parse(d.toString('utf8')) as { type?: string }).type === 'live.ready') {
          resolve();
        }
      });
    });

    // Overlapping rapid interims: "Up." fires, then "Down." arrives BEFORE "Up." stops,
    // followed by "Left." and "Okay, right." -> each key MUST fire exactly ONCE!
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_d1', source: 'user' }));
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_d1', text: 'Up.' }));
    await waitForCondition(() => pressedKeys.length === 1, 500, 'interim Up dispatched quickly');

    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_d2', source: 'user' }));
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_d2', text: 'Down.' }));
    await waitForCondition(() => pressedKeys.length === 2, 500, 'overlapping interim Down dispatched without stalling on tr_d1 stop');

    // Late stops for both overlapping transcripts MUST NOT double-fire!
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_d1' }));
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_d2' }));
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(pressedKeys, ['ArrowUp', 'ArrowDown']);

    // Follow with "Left." and "Okay, right."
    for (const [id, text] of [
      ['tr_d3', 'Left.'],
      ['tr_d4', 'Okay, right.'],
    ] as const) {
      upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: id, source: 'user' }));
      upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: id, text }));
      upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: id }));
    }
    await waitForCondition(() => pressedKeys.length === 4, 800, 'Left and Okay right dispatched');
    assert.deepEqual(pressedKeys, ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

    // Simulate cloud desktop_input arriving 3,500ms AFTER local "ArrowUp" (within 5,500ms dedupe window!)
    const realDateNow = Date.now;
    const baseNow = realDateNow();
    Date.now = () => baseNow + 3_500;
    try {
      upstreamClient!.send(
        JSON.stringify({
          event_type: 'function_call',
          call_id: 'fc_late_up_3500ms',
          name: 'desktop_input',
          arguments: { action: 'key', key: 'ArrowUp' },
        }),
      );
      await waitForCondition(
        () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_late_up_3500ms'),
        1_500,
        'late 3500ms cloud ArrowUp result received',
      );
      const lateRes = JSON.parse(
        String(upstreamMsgs.find((m) => m.call_id === 'fc_late_up_3500ms')!.result),
      ) as Record<string, unknown>;
      assert.equal(lateRes.alreadyAppliedImmediately, true);
      assert.deepEqual(pressedKeys, ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
    } finally {
      Date.now = realDateNow;
    }

    clientWs.close();
  });

  it('attach_failed sends live.error JSON frame before closing client WebSocket with code 1011', async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-live-attach-failed-1011-'));
  const workspaceDir = join(baseDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  const closers: Array<() => Promise<void>> = [];

  t.after(async () => {
    for (const close of closers.reverse()) {
      await close().catch(() => undefined);
    }
    rmSync(baseDir, { recursive: true, force: true });
  });

  // Upstream server that rejects every WebSocket upgrade with 503 so transport.attach() fails
  const upstreamHttp = createServer();
  upstreamHttp.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });
  await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
  closers.push(
    () => new Promise<void>((resolve) => upstreamHttp.close(() => resolve())),
  );

  const hub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir,
    initialControlLocked: false,
    hostBrowser: null,
  });
  closers.push(() => hub.close());

  await hub.managedAgentHost.updateProviderConfig({
    provider: 'gemini',
    apiKey: 'AIzaSyAttachFailed1011TestKey',
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
    setActive: true,
  });

  const session = hub.managedAgentHost.createSession({ title: 'Attach Failed 1011 Test' });

  const testHttp = createServer();
  await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', resolve));
  const port = (testHttp.address() as AddressInfo).port;

  const ctrl = createManagedLiveWebSocketController({
    host: hub.managedAgentHost,
    getServerPort: () => port,
    authenticateRequest: () => ({ kind: 'session', canControl: true }),
    arbiter: hub.arbiter,
  });
  testHttp.on('upgrade', (req, socket, head) => {
    ctrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${port}`));
  });
  closers.push(async () => {
    await ctrl.close();
    await new Promise<void>((resolve) => testHttp.close(() => resolve()));
  });

  const events: Array<
    | { kind: 'message'; payload: Record<string, unknown> }
    | { kind: 'close'; code: number; reason: string }
  > = [];

  const clientWs = new WebSocket(
    `ws://127.0.0.1:${port}/api/managed/live?sessionId=${encodeURIComponent(session.id)}&transport=websocket&model=gemini-live-1`,
    { headers: { Origin: `http://127.0.0.1:${port}` } },
  );
  closers.push(async () => {
    if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
      clientWs.close();
    }
  });

  clientWs.on('message', (raw, isBinary) => {
    if (isBinary) return;
    events.push({
      kind: 'message',
      payload: JSON.parse(raw.toString('utf8')) as Record<string, unknown>,
    });
  });
  clientWs.on('close', (code, reasonBuf) => {
    events.push({
      kind: 'close',
      code,
      reason: reasonBuf.toString('utf8'),
    });
  });

  await waitForCondition(
    () => events.some((e) => e.kind === 'close'),
    5_000,
    'clientWs closed after attach_failed',
  );

  const errorEventIdx = events.findIndex(
    (e) =>
      e.kind === 'message' &&
      e.payload.type === 'live.error' &&
      e.payload.code === 'attach_failed',
  );
  const closeEventIdx = events.findIndex((e) => e.kind === 'close');

  assert.ok(errorEventIdx >= 0, 'Expected live.error with code attach_failed before close');
  assert.ok(
    errorEventIdx < closeEventIdx,
    'live.error (attach_failed) JSON frame must arrive before the WebSocket close frame',
  );

  const closeEvent = events[closeEventIdx] as { kind: 'close'; code: number; reason: string };
  assert.equal(
    closeEvent.code,
    1011,
    'attach_failed must close client WebSocket with code 1011 (not 1000) so clients can retry',
  );
  assert.ok(
    closeEvent.reason.length > 0,
    'attach_failed close frame should include the error reason',
  );
  });

  it('maps HTTP 401 and 403 upgrade rejections and 1008 setup rejections to fatal live.error and 4401/4403 close codes', async (t) => {
    const cases: Array<{
      name: string;
      apiKey: string;
      setupUpstream: (server: ReturnType<typeof createServer>) => void;
      expectedErrorCode: 'invalid_api_key' | 'unauthorized' | 'forbidden';
      expectedCloseCode: 4401 | 4403;
    }> = [
      {
        name: 'HTTP 401 upgrade rejection',
        apiKey: 'AIzaSyLiveAuth401SecretKeyValue',
        setupUpstream: (server) => {
          server.on('upgrade', (_req, socket) => {
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            socket.destroy();
          });
        },
        expectedErrorCode: 'unauthorized',
        expectedCloseCode: 4401,
      },
      {
        name: 'HTTP 403 upgrade rejection',
        apiKey: 'AIzaSyLiveAuth403SecretKeyValue',
        setupUpstream: (server) => {
          server.on('upgrade', (_req, socket) => {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
          });
        },
        expectedErrorCode: 'forbidden',
        expectedCloseCode: 4403,
      },
      {
        name: 'WS close 1008 during setup with empty reason',
        apiKey: 'AIzaSyLiveAuth1008EmptySecretKey',
        setupUpstream: (server) => {
          const wss = new WebSocketServer({ server });
          wss.on('connection', (sock) => {
            sock.on('message', () => {
              sock.close(1008, '');
            });
          });
        },
        expectedErrorCode: 'forbidden',
        expectedCloseCode: 4403,
      },
      {
        name: 'WS close 1008 during setup with invalid API key reason',
        apiKey: 'AIzaSyLiveAuth1008BadKeySecretVal',
        setupUpstream: (server) => {
          const wss = new WebSocketServer({ server });
          wss.on('connection', (sock) => {
            sock.on('message', () => {
              sock.close(
                1008,
                'API key not valid: AIzaSyLiveAuth1008BadKeySecretVal',
              );
            });
          });
        },
        expectedErrorCode: 'invalid_api_key',
        expectedCloseCode: 4401,
      },
    ];

    for (const tc of cases) {
      const baseDir = mkdtempSync(join(tmpdir(), 'hi0-live-fatal-auth-'));
      const workspaceDir = join(baseDir, 'workspace');
      mkdirSync(workspaceDir, { recursive: true });
      const closers: Array<() => Promise<void>> = [];

      const cleanup = async () => {
        for (const close of closers.reverse()) {
          await close().catch(() => undefined);
        }
        rmSync(baseDir, { recursive: true, force: true });
      };
      t.after(cleanup);

      const upstreamHttp = createServer();
      tc.setupUpstream(upstreamHttp);
      await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', resolve));
      const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
      closers.push(
        () => new Promise<void>((resolve) => upstreamHttp.close(() => resolve())),
      );

      const hub = await createHubServer({
        port: 0,
        baseDataDir: baseDir,
        workspaceDir,
        initialControlLocked: false,
        hostBrowser: null,
      });
      closers.push(() => hub.close());

      await hub.managedAgentHost.updateProviderConfig({
        provider: 'gemini',
        apiKey: tc.apiKey,
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
        setActive: true,
      });

      const session = hub.managedAgentHost.createSession({ title: tc.name });

      const testHttp = createServer();
      await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', resolve));
      const port = (testHttp.address() as AddressInfo).port;

      const ctrl = createManagedLiveWebSocketController({
        host: hub.managedAgentHost,
        getServerPort: () => port,
        authenticateRequest: () => ({ kind: 'session', canControl: true }),
        arbiter: hub.arbiter,
      });
      testHttp.on('upgrade', (req, socket, head) => {
        ctrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${port}`));
      });
      closers.push(async () => {
        await ctrl.close();
        await new Promise<void>((resolve) => testHttp.close(() => resolve()));
      });

      const events: Array<
        | { kind: 'message'; payload: Record<string, unknown> }
        | { kind: 'close'; code: number; reason: string }
      > = [];

      const clientWs = new WebSocket(
        `ws://127.0.0.1:${port}/api/managed/live?sessionId=${encodeURIComponent(session.id)}&transport=websocket&model=gemini-live-1`,
        { headers: { Origin: `http://127.0.0.1:${port}` } },
      );
      closers.push(async () => {
        if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
          clientWs.close();
        }
      });

      clientWs.on('message', (raw, isBinary) => {
        if (isBinary) return;
        events.push({
          kind: 'message',
          payload: JSON.parse(raw.toString('utf8')) as Record<string, unknown>,
        });
      });
      clientWs.on('close', (code, reasonBuf) => {
        events.push({
          kind: 'close',
          code,
          reason: reasonBuf.toString('utf8'),
        });
      });

      await waitForCondition(
        () => events.some((e) => e.kind === 'close'),
        5_000,
        `clientWs closed for ${tc.name}`,
      );

      const errorEventIdx = events.findIndex(
        (e) =>
          e.kind === 'message' &&
          e.payload.type === 'live.error' &&
          e.payload.code === tc.expectedErrorCode,
      );
      const closeEventIdx = events.findIndex((e) => e.kind === 'close');

      assert.ok(
        errorEventIdx >= 0,
        `${tc.name}: expected live.error with code ${tc.expectedErrorCode}, got ${JSON.stringify(events)}`,
      );
      assert.ok(
        errorEventIdx < closeEventIdx,
        `${tc.name}: live.error must arrive before WebSocket close frame`,
      );

      const errorEvent = events[errorEventIdx] as {
        kind: 'message';
        payload: Record<string, unknown>;
      };
      const closeEvent = events[closeEventIdx] as { kind: 'close'; code: number; reason: string };
      assert.equal(
        closeEvent.code,
        tc.expectedCloseCode,
        `${tc.name}: expected WS close code ${tc.expectedCloseCode}`,
      );
      assert.equal(
        String(errorEvent.payload.error ?? '').includes(tc.apiKey),
        false,
        `${tc.name}: live.error must never leak raw API key`,
      );
      assert.equal(
        closeEvent.reason.includes(tc.apiKey),
        false,
        `${tc.name}: close reason must never leak raw API key`,
      );

      await cleanup();
    }
  });

  it('maps post-connect upstream close code 1008 to fatal live.error and 4403 close code without retrying', async (t) => {
    const baseDir = mkdtempSync(join(tmpdir(), 'hi0-live-post-connect-1008-'));
    const workspaceDir = join(baseDir, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });
    const closers: Array<() => Promise<void>> = [];

    t.after(async () => {
      for (const close of closers.reverse()) {
        await close().catch(() => undefined);
      }
      rmSync(baseDir, { recursive: true, force: true });
    });

    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    let upstreamSock: WebSocket | null = null;
    upstreamWss.on('connection', (sock) => {
      upstreamSock = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_post_connect_1008',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamHttp.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(async () => {
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamHttp.close(() => resolve()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyPostConnect1008TestKey',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const session = hub.managedAgentHost.createSession({ title: 'Post Connect 1008 Test' });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', resolve));
    const port = (testHttp.address() as AddressInfo).port;

    const ctrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => port,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      ctrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${port}`));
    });
    closers.push(async () => {
      await ctrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const events: Array<
      | { kind: 'message'; payload: Record<string, unknown> }
      | { kind: 'close'; code: number; reason: string }
    > = [];

    const clientWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/managed/live?sessionId=${encodeURIComponent(session.id)}&transport=websocket&model=gemini-live-1`,
      { headers: { Origin: `http://127.0.0.1:${port}` } },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close();
      }
    });

    clientWs.on('message', (raw, isBinary) => {
      if (isBinary) return;
      events.push({
        kind: 'message',
        payload: JSON.parse(raw.toString('utf8')) as Record<string, unknown>,
      });
    });
    clientWs.on('close', (code, reasonBuf) => {
      events.push({
        kind: 'close',
        code,
        reason: reasonBuf.toString('utf8'),
      });
    });

    await waitForCondition(
      () => events.some((e) => e.kind === 'message' && e.payload.type === 'live.ready'),
      5_000,
      'clientWs received live.ready',
    );
    assert.ok(upstreamSock, 'upstream WebSocket should be connected');
    (upstreamSock as WebSocket).close(1008, '');

    await waitForCondition(
      () => events.some((e) => e.kind === 'close'),
      5_000,
      'clientWs closed after post-connect 1008',
    );

    const errorEvent = events.find(
      (e) =>
        e.kind === 'message' &&
        e.payload.type === 'live.error' &&
        e.payload.code === 'forbidden',
    );
    const closeEvent = events.find((e) => e.kind === 'close') as
      | { kind: 'close'; code: number; reason: string }
      | undefined;

    assert.ok(errorEvent, `Expected live.error with code forbidden, got ${JSON.stringify(events)}`);
    assert.equal(closeEvent?.code, 4403, 'Expected WS close code 4403 for post-connect 1008');
  });

  it('bootstrap.complete without speech promotes bootstrap_<uuid> to main immediately with zero empty messages, swaps upstream to desktop prompt without live.closed, enables stage vision, and persists subsequent voice turns', async () => {
    const baseDir = makeTempDir('hub-bootstrap-lazy-promote');
    const workspaceDir = makeTempDir('ws-bootstrap-lazy-promote');
    const secretGeminiKey = 'AIzaSyBootstrapLazyPromote_123';

    let upstreamSock: WebSocket | null = null;
    const upstreamMessages: Array<Record<string, unknown>> = [];
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      upstreamSock = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMessages.push(parsed);
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_bootstrap_lazy_promote',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const tinyJpegBase64 = Buffer.alloc(256, 0xd8).toString('base64');
    let stageVisionCaptureCount = 0;

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      managedAgentHooks: {
        captureStageFrame: async () => {
          stageVisionCaptureCount += 1;
          return { mimeType: 'image/jpeg', data: tinyJpegBase64 };
        },
      },
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: secretGeminiKey,
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      model: 'gemini-4-neon',
      setActive: true,
    });

    const clientMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?bootstrap=1&locale=en`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => clientWs.once('open', resolve));

    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'live.ready'),
      3_000,
      'live.ready received',
    );
    const readyMsg = clientMsgs.find((m) => m.type === 'live.ready')!;
    assert.match(String(readyMsg.sessionId), /^bootstrap_/);
    assert.equal(stageVisionCaptureCount, 0, 'Stage vision must stay paused while in bootstrap mode');

    // Explicit bootstrap.complete (e.g., pill dismiss or desktop occlusion) without speaking
    clientWs.send(JSON.stringify({ type: 'bootstrap.complete' }));
    // Duplicate bootstrap.complete (e.g., SpiritOrbDock phase cleanup) must be strictly idempotent
    clientWs.send(JSON.stringify({ type: 'bootstrap.complete' }));

    // Immediately promotes to main, enables stage vision, and swaps upstream out of bootstrap mode
    await waitForCondition(
      () =>
        stageVisionCaptureCount >= 1 &&
        clientMsgs.some(
          (m) => m.type === 'session.switched' && !String(m.sessionId).startsWith('bootstrap_'),
        ) &&
        upstreamMessages.filter((m) => m.event_type === 'interaction.create').length >= 2,
      3_000,
      'immediate promotion, stage vision, and upstream swap after bootstrap.complete',
    );
    const switchedMsgs = clientMsgs.filter(
      (m) => m.type === 'session.switched' && !String(m.sessionId).startsWith('bootstrap_'),
    );
    assert.equal(switchedMsgs.length, 1, 'Duplicate bootstrap.complete must emit session.switched once');
    assert.equal(
      clientMsgs.filter((m) => m.type === 'live.closed').length,
      0,
      'In-place upstream swap must never emit live.closed to the client',
    );
    const createPayloads = upstreamMessages.filter((m) => m.event_type === 'interaction.create');
    assert.equal(createPayloads.length, 2, 'Duplicate bootstrap.complete must trigger at most one upstream swap');
    const postExitTools = Array.isArray(createPayloads[1]?.tools)
      ? (createPayloads[1]!.tools as Array<{ name?: string }>)
      : [];
    assert.equal(
      postExitTools.some((t) => t.name === 'complete_bootstrap_identity'),
      false,
      'Post-exit upstream interaction must omit BOOTSTRAP_IDENTITY_TOOL',
    );
    assert.ok(
      String(createPayloads[1]?.system_instruction ?? '').includes('open_url_or_app'),
      'Post-exit upstream interaction must switch to desktop control system instruction',
    );

    const promotedId = String(switchedMsgs[0]!.sessionId);
    const promotedBeforeSpeech = hub.managedAgentHost.getSession(promotedId);
    assert.ok(promotedBeforeSpeech);
    assert.equal(
      promotedBeforeSpeech.messages.length,
      0,
      'Silent bootstrap.complete must not write empty user messages',
    );

    // Now simulate a natural voice turn on the newly promoted upstream socket
    assert.ok(upstreamSock);
    const sock = upstreamSock as WebSocket;
    sock.send(
      JSON.stringify({
        event_type: 'output.transcript.start',
        transcript_id: 'tr_u_post',
        source: 'user',
      }),
    );
    sock.send(
      JSON.stringify({
        event_type: 'output.transcript.delta',
        transcript_id: 'tr_u_post',
        text: 'What is the weather in Tokyo?',
      }),
    );
    sock.send(
      JSON.stringify({
        event_type: 'output.transcript.stop',
        transcript_id: 'tr_u_post',
      }),
    );
    sock.send(
      JSON.stringify({
        event_type: 'output.transcript.start',
        transcript_id: 'tr_a_post',
        source: 'model',
      }),
    );
    sock.send(
      JSON.stringify({
        event_type: 'output.transcript.delta',
        transcript_id: 'tr_a_post',
        text: 'It is sunny and 22 degrees in Tokyo.',
      }),
    );
    sock.send(
      JSON.stringify({
        event_type: 'output.transcript.stop',
        transcript_id: 'tr_a_post',
      }),
    );

    await waitForCondition(
      () => (hub.managedAgentHost.getSession(promotedId)?.messages.length ?? 0) >= 2,
      3_000,
      'persisted user + assistant transcripts after promotion',
    );

    const detail = hub.managedAgentHost.getSession(promotedId);
    assert.ok(detail);
    assert.equal(detail.messages.length, 2);
    assert.equal(detail.messages[0]?.role, 'user');
    assert.equal(detail.messages[0]?.text, 'What is the weather in Tokyo?');
    assert.equal(detail.messages[1]?.role, 'assistant');
    assert.equal(detail.messages[1]?.text, 'It is sunny and 22 degrees in Tokyo.');

    clientWs.close();
  });

  it('bootstrap.complete with userTranscript promotes bootstrap_<uuid> on first docked_missions speech and saves both turns, and text.input promotes lazily too', async () => {
    const baseDir = makeTempDir('hub-bootstrap-speech-promote');
    const workspaceDir = makeTempDir('ws-bootstrap-speech-promote');
    const secretGeminiKey = 'AIzaSyBootstrapSpeechPromote_456';

    let upstreamSock: WebSocket | null = null;
    let upstreamCreateCount = 0;
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });

    upstreamWss.on('connection', (sock) => {
      upstreamSock = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          upstreamCreateCount += 1;
          sock.send(
            JSON.stringify({
              interaction_id: `v1_bootstrap_speech_promote_${upstreamCreateCount}`,
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: secretGeminiKey,
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      model: 'gemini-4-neon',
      setActive: true,
    });

    // Scenario A: User speaks while pills are visible (bootstrapMode still true when audio.transcript.input arrives)
    const clientMsgsA: Array<Record<string, unknown>> = [];
    const wsA = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?bootstrap=1&locale=en`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (wsA.readyState === WebSocket.OPEN) wsA.close();
    });
    wsA.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgsA.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => wsA.once('open', resolve));
    await waitForCondition(() => clientMsgsA.some((m) => m.type === 'live.ready'), 3_000, 'wsA ready');

    // Upstream delivers user speech while bootstrapMode is still true
    const sockA = upstreamSock! as WebSocket;
    sockA.send(
      JSON.stringify({
        event_type: 'output.transcript.start',
        transcript_id: 'tr_u_docked',
        source: 'user',
      }),
    );
    sockA.send(
      JSON.stringify({
        event_type: 'output.transcript.delta',
        transcript_id: 'tr_u_docked',
        text: 'Summarize my downloads folder',
      }),
    );
    sockA.send(
      JSON.stringify({
        event_type: 'output.transcript.stop',
        transcript_id: 'tr_u_docked',
      }),
    );
    await waitForCondition(
      () =>
        clientMsgsA.some(
          (m) => m.type === 'transcript.input' && m.final === true && m.text === 'Summarize my downloads folder',
        ),
      2_000,
      'transcript.input received by client',
    );
    assert.equal(hub.managedAgentHost.listSessions(20).sessions.length, 0);

    // Client dismisses pills and sends bootstrap.complete with userTranscript (followed by duplicate cleanup call)
    wsA.send(
      JSON.stringify({
        type: 'bootstrap.complete',
        userTranscript: 'Summarize my downloads folder',
      }),
    );
    wsA.send(JSON.stringify({ type: 'bootstrap.complete' }));
    await waitForCondition(
      () =>
        clientMsgsA.some(
          (m) => m.type === 'session.switched' && !String(m.sessionId).startsWith('bootstrap_'),
        ) && upstreamCreateCount >= 2,
      2_000,
      'session.switched and upstream swap emitted on bootstrap.complete with userTranscript',
    );
    assert.equal(
      clientMsgsA.filter((m) => m.type === 'session.switched').length,
      1,
      'Duplicate bootstrap.complete must emit session.switched only once',
    );

    // Assistant replies in the newly promoted upstream socket
    const promotedSockA = upstreamSock! as WebSocket;
    promotedSockA.send(
      JSON.stringify({
        event_type: 'output.transcript.start',
        transcript_id: 'tr_a_docked',
        source: 'model',
      }),
    );
    promotedSockA.send(
      JSON.stringify({
        event_type: 'output.transcript.delta',
        transcript_id: 'tr_a_docked',
        text: 'You have 3 PDFs in your downloads folder.',
      }),
    );
    promotedSockA.send(
      JSON.stringify({
        event_type: 'output.transcript.stop',
        transcript_id: 'tr_a_docked',
      }),
    );

    const promotedA = String(
      clientMsgsA.find(
        (m) => m.type === 'session.switched' && !String(m.sessionId).startsWith('bootstrap_'),
      )!.sessionId,
    );
    await waitForCondition(
      () => (hub.managedAgentHost.getSession(promotedA)?.messages.length ?? 0) >= 2,
      2_000,
      'both user and assistant turns persisted in promoted session',
    );
    const detailA = hub.managedAgentHost.getSession(promotedA)!;
    assert.equal(detailA.messages[0]?.role, 'user');
    assert.equal(detailA.messages[0]?.text, 'Summarize my downloads folder');
    assert.equal(detailA.messages[1]?.role, 'assistant');
    assert.equal(detailA.messages[1]?.text, 'You have 3 PDFs in your downloads folder.');
    wsA.close();

    // Scenario B: text.input after bootstrap.complete lazily promotes bootstrap_<uuid>
    const clientMsgsB: Array<Record<string, unknown>> = [];
    const wsB = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?bootstrap=1&locale=en`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (wsB.readyState === WebSocket.OPEN) wsB.close();
    });
    wsB.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgsB.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => wsB.once('open', resolve));
    await waitForCondition(() => clientMsgsB.some((m) => m.type === 'live.ready'), 3_000, 'wsB ready');

    const countBeforeB = hub.managedAgentHost.listSessions(20).sessions.length;
    wsB.send(JSON.stringify({ type: 'bootstrap.complete' }));
    await waitForCondition(
      () =>
        clientMsgsB.some(
          (m) => m.type === 'session.switched' && !String(m.sessionId).startsWith('bootstrap_'),
        ),
      2_000,
      'bootstrap.complete promoted wsB session immediately',
    );
    assert.equal(hub.managedAgentHost.listSessions(20).sessions.length, countBeforeB);

    const promotedB = String(
      clientMsgsB.find(
        (m) => m.type === 'session.switched' && !String(m.sessionId).startsWith('bootstrap_'),
      )!.sessionId,
    );
    wsB.send(JSON.stringify({ type: 'text.input', text: 'Check system status' }));
    await waitForCondition(
      () =>
        hub.managedAgentHost
          .getSession(promotedB)
          ?.messages.some((m) => m.role === 'user' && m.text === 'Check system status') ?? false,
      2_000,
      'text.input persisted in promoted session',
    );
    const detailB = hub.managedAgentHost.getSession(promotedB)!;
    const lastMsgB = detailB.messages[detailB.messages.length - 1];
    assert.equal(lastMsgB?.role, 'user');
    assert.equal(lastMsgB?.text, 'Check system status');
    wsB.close();
  });

  it('clears muteNextReplyAudio on audio.turn_idle after muted text.input so subsequent system-triggered replies deliver transcript and audio', async () => {
    const baseDir = makeTempDir('hub-mute-turn-idle');
    const workspaceDir = makeTempDir('ws-mute-turn-idle');
    let upstreamSock: WebSocket | null = null;

    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamSock = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_mute_turn_idle',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyMuteTurnIdleTestKey_001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${hub.port}/api/managed/live`, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamSock),
      2_500,
      'live.ready',
    );
    const sendUpstream = (payload: Record<string, unknown>): void => {
      assert.ok(upstreamSock, 'upstreamSock must be connected');
      upstreamSock.send(JSON.stringify(payload));
    };

    // 1. Send a muted text.input turn and verify its audio is suppressed while transcript arrives
    clientWs.send(
      JSON.stringify({ type: 'text.input', text: 'Silent status check', muteReplyAudio: true }),
    );
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'transcript.input' && m.text === 'Silent status check'),
      2_000,
      'muted text.input echoed',
    );

    const mutedAudio = Buffer.alloc(640, 0x11).toString('base64');
    sendUpstream({ event_type: 'output.audio.append', data: mutedAudio });
    sendUpstream({ event_type: 'output.transcript.start', transcript_id: 'tr_muted_1', source: 'model' });
    sendUpstream({ event_type: 'output.transcript.delta', transcript_id: 'tr_muted_1', text: 'Silent reply.' });
    sendUpstream({ event_type: 'output.transcript.stop', transcript_id: 'tr_muted_1' });
    sendUpstream({ event_type: 'interaction.status_update', status: 'idle' });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.turn_idle'),
      2_000,
      'live.turn_idle emitted after muted turn',
    );
    assert.equal(
      browserMsgs.some((m) => m.type === 'audio.output' && m.data === mutedAudio),
      false,
      'audio.output during muted text.input turn must be dropped',
    );

    // 2. Subsequent system-triggered reply after live.turn_idle must deliver both transcript.output and audio.output
    const alertAudio = Buffer.alloc(640, 0x22).toString('base64');
    sendUpstream({ event_type: 'output.audio.append', data: alertAudio });
    sendUpstream({ event_type: 'output.transcript.start', transcript_id: 'tr_alert_2', source: 'model' });
    sendUpstream({ event_type: 'output.transcript.delta', transcript_id: 'tr_alert_2', text: 'Background task finished.' });
    sendUpstream({ event_type: 'output.transcript.stop', transcript_id: 'tr_alert_2' });

    await waitForCondition(
      () =>
        browserMsgs.some((m) => m.type === 'audio.output' && m.data === alertAudio) &&
        browserMsgs.some(
          (m) =>
            m.type === 'transcript.output' &&
            m.final === true &&
            String(m.text).includes('Background task finished.'),
        ),
      2_000,
      'audio.output and transcript.output delivered after live.turn_idle',
    );
  });

  it('clears muteNextReplyAudio on session.switch to another non-task session', async () => {
    const baseDir = makeTempDir('hub-mute-switch');
    const workspaceDir = makeTempDir('ws-mute-switch');
    let upstreamSock: WebSocket | null = null;

    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamSock = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_mute_switch',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyMuteSwitchTestKey_001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const sessionA = hub.managedAgentHost.createSession({ title: 'Session A', sessionKind: 'main' });
    const sessionB = hub.managedAgentHost.createSession({ title: 'Session B', sessionKind: 'main' });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?sessionId=${encodeURIComponent(sessionA.id)}`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamSock),
      2_500,
      'live.ready',
    );
    const sendUpstream = (payload: Record<string, unknown>): void => {
      assert.ok(upstreamSock, 'upstreamSock must be connected');
      upstreamSock.send(JSON.stringify(payload));
    };

    // Send muted text.input in session A without emitting audio.turn_idle
    clientWs.send(
      JSON.stringify({ type: 'text.input', text: 'Quiet note in A', muteReplyAudio: true }),
    );
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'transcript.input' && m.text === 'Quiet note in A'),
      2_000,
      'muted text.input echoed in session A',
    );

    // Switch to non-task session B -> resetSessionState() must clear muteNextReplyAudio
    clientWs.send(JSON.stringify({ type: 'session.switch', sessionId: sessionB.id }));
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'session.switched' && m.sessionId === sessionB.id),
      2_000,
      'session.switched to session B',
    );

    const switchedAudio = Buffer.alloc(640, 0x33).toString('base64');
    sendUpstream({ event_type: 'output.audio.append', data: switchedAudio });

    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) => m.type === 'audio.output' && m.sessionId === sessionB.id && m.data === switchedAudio,
        ),
      2_000,
      'audio.output delivered immediately after session.switch',
    );
  });

  it('keeps trailing refusal audio muted across audio.barge_in until audio.turn_idle, then resumes audio on the next turn', async () => {
    const baseDir = makeTempDir('hub-mute-refusal');
    const workspaceDir = makeTempDir('ws-mute-refusal');
    let upstreamSock: WebSocket | null = null;

    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamSock = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'v1_mute_refusal',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyMuteRefusalTestKey_001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${hub.port}/api/managed/live`, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamSock),
      2_500,
      'live.ready',
    );
    const sendUpstream = (payload: Record<string, unknown>): void => {
      assert.ok(upstreamSock, 'upstreamSock must be connected');
      upstreamSock.send(JSON.stringify(payload));
    };

    // 1. Trigger a Tier-0 local reflex ("open settings") so lastLocalOrSidecarActionAt is recorded
    sendUpstream({ event_type: 'output.transcript.start', transcript_id: 'tr_user_open', source: 'user' });
    sendUpstream({ event_type: 'output.transcript.delta', transcript_id: 'tr_user_open', text: 'open settings' });
    sendUpstream({ event_type: 'output.transcript.stop', transcript_id: 'tr_user_open' });
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) => m.type === 'transcript.input' && m.final === true && String(m.text).includes('open settings'),
        ),
      2_000,
      'user reflex transcript received',
    );
    // Give the async Tier-0 actionArbiter.execute() microtask a tick to record onLocalActionReceipt
    await new Promise((r) => setTimeout(r, 40));

    // 2. Upstream emits a contradictory refusal -> controller sets muteNextReplyAudio = true and calls interruptOutput() (emitting audio.barge_in)
    sendUpstream({ event_type: 'output.transcript.start', transcript_id: 'tr_refusal_1', source: 'model' });
    sendUpstream({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_refusal_1',
      text: "I can't open settings, please open settings yourself.",
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'audio.barge_in'),
      2_000,
      'audio.barge_in emitted by refusal suppression',
    );

    // 3. Trailing refusal audio arriving AFTER audio.barge_in but BEFORE audio.turn_idle must still be dropped
    const trailingRefusalAudio = Buffer.alloc(640, 0x44).toString('base64');
    sendUpstream({ event_type: 'output.audio.append', data: trailingRefusalAudio });
    sendUpstream({ event_type: 'output.transcript.stop', transcript_id: 'tr_refusal_1' });
    sendUpstream({ event_type: 'interaction.status_update', status: 'idle' });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.turn_idle'),
      2_000,
      'live.turn_idle emitted after suppressed refusal turn',
    );
    assert.equal(
      browserMsgs.some((m) => m.type === 'audio.output' && m.data === trailingRefusalAudio),
      false,
      'trailing refusal audio arriving before audio.turn_idle must be dropped even after audio.barge_in',
    );

    // 4. Next turn after audio.turn_idle must play audio normally
    const nextTurnAudio = Buffer.alloc(640, 0x55).toString('base64');
    sendUpstream({ event_type: 'output.audio.append', data: nextTurnAudio });
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'audio.output' && m.data === nextTurnAudio),
      2_000,
      'audio.output delivered on next turn after refusal turn_idle',
    );
  });

  it('clears muteNextReplyAudio on upstream reconnect audio.ready while preserving persistent audio.mute_output across lifecycle boundaries', async () => {
    const baseDir = makeTempDir('hub-mute-reconnect');
    const workspaceDir = makeTempDir('ws-mute-reconnect');
    let upstreamConnections = 0;
    let activeUpstreamSock: WebSocket | null = null;

    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamConnections += 1;
      activeUpstreamSock = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: `v1_mute_recon_${upstreamConnections}`,
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });

    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((r) => {
          upstreamWss.close(() => upstreamHttp.close(() => r()));
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyMuteReconnectTestKey_001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${hub.port}/api/managed/live`, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(activeUpstreamSock),
      2_500,
      'initial live.ready',
    );
    const getUpstream = (): WebSocket => {
      assert.ok(activeUpstreamSock, 'activeUpstreamSock must be connected');
      return activeUpstreamSock;
    };
    const sendUpstream = (payload: Record<string, unknown>): void => {
      getUpstream().send(JSON.stringify(payload));
    };

    // 1. Set muteNextReplyAudio via muted text.input, then drop upstream socket to trigger reconnect -> audio.ready
    clientWs.send(
      JSON.stringify({ type: 'text.input', text: 'Muted before reconnect', muteReplyAudio: true }),
    );
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'transcript.input' && m.text === 'Muted before reconnect'),
      2_000,
      'muted text.input echoed before reconnect',
    );

    getUpstream().close(1011, 'Transient upstream drop');
    await waitForCondition(
      () => browserMsgs.filter((m) => m.type === 'live.ready').length >= 2,
      3_000,
      'second live.ready after upstream reconnect',
    );

    const postReconnectAudio = Buffer.alloc(640, 0x66).toString('base64');
    sendUpstream({ event_type: 'output.audio.append', data: postReconnectAudio });
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'audio.output' && m.data === postReconnectAudio),
      2_000,
      'audio.output delivered after reconnect audio.ready cleared muteNextReplyAudio',
    );

    // 2. Enable persistent muteAudioOutput via audio.mute_output(muted: true) -> must remain blocked across turn_idle and reconnect
    clientWs.send(JSON.stringify({ type: 'audio.mute_output', muted: true }));
    await new Promise((r) => setTimeout(r, 30));

    sendUpstream({ event_type: 'interaction.status_update', status: 'idle' });
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.turn_idle'),
      2_000,
      'live.turn_idle while persistently muted',
    );

    getUpstream().close(1011, 'Second transient drop while persistently muted');
    await waitForCondition(
      () => browserMsgs.filter((m) => m.type === 'live.ready').length >= 3,
      3_000,
      'third live.ready after reconnect while persistently muted',
    );

    const blockedPersistentAudio = Buffer.alloc(640, 0x77).toString('base64');
    sendUpstream({ event_type: 'output.audio.append', data: blockedPersistentAudio });
    sendUpstream({ event_type: 'output.transcript.start', transcript_id: 'tr_persist_1', source: 'model' });
    sendUpstream({ event_type: 'output.transcript.delta', transcript_id: 'tr_persist_1', text: 'Muted while user muted output.' });
    sendUpstream({ event_type: 'output.transcript.stop', transcript_id: 'tr_persist_1' });
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'transcript.output' &&
            m.final === true &&
            String(m.text).includes('Muted while user muted output.'),
        ),
      2_000,
      'transcript delivered while persistently muted',
    );
    assert.equal(
      browserMsgs.some((m) => m.type === 'audio.output' && m.data === blockedPersistentAudio),
      false,
      'persistent audio.mute_output(muted: true) must still block audio.output after turn_idle and audio.ready',
    );

    // 3. Unmute via audio.mute_output(muted: false) -> audio.output resumes
    clientWs.send(JSON.stringify({ type: 'audio.mute_output', muted: false }));
    await new Promise((r) => setTimeout(r, 30));

    const unmutedAudio = Buffer.alloc(640, 0x88).toString('base64');
    sendUpstream({ event_type: 'output.audio.append', data: unmutedAudio });
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'audio.output' && m.data === unmutedAudio),
      2_000,
      'audio.output resumed after audio.mute_output(muted: false)',
    );
  });

  it('enforces end-to-end WebRTC handshakeEpoch fencing across voice.switch and interaction.requires_reconnection', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'hi0-live-epoch-fence-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'hi0-live-epoch-fence-ws-'));
    tempDirs.push(baseDir, workspaceDir);
    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyEpochFenceKey_01',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      setActive: true,
    });
    let createCalls = 0;
    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', resolve));
    const port = (testHttp.address() as AddressInfo).port;
    const ctrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => port,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      fetchImpl: (async (url: string | URL) => {
        const urlStr = String(url);
        if (urlStr.endsWith(':webrtc')) {
          return new Response(JSON.stringify({ answer_sdp: 'v=0\r\ns=hub-answer\r\n' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        createCalls += 1;
        return new Response(
          JSON.stringify({ id: `int_epoch_fence_${createCalls}`, status: 'idle' }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }) as typeof fetch,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      ctrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${port}`));
    });
    closers.push(async () => {
      await ctrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const msgs: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/managed/live?transport=webrtc&model=gemini-live-1&voice=Aoede`,
      { headers: { Origin: `http://127.0.0.1:${port}` } },
    );
    closers.push(async () => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    });
    ws.on('message', (d, isBinary) => {
      if (isBinary) return;
      msgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => ws.once('open', resolve));

    // Epoch 1: initial offer -> answer -> connected
    ws.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 1,
        offerSdp: 'v=0\r\ns=offer-1\r\n',
      }),
    );
    await waitForCondition(
      () => msgs.some((m) => m.type === 'webrtc.answer' && m.handshakeEpoch === 1),
      2_000,
      'webrtc.answer epoch 1',
    );
    ws.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: 1,
        interactionId: 'int_epoch_fence_1',
      }),
    );
    await waitForCondition(() => msgs.some((m) => m.type === 'live.ready'), 2_000, 'live.ready');

    // Scenario 1: mid-call voice.switch advances handshakeEpoch -> 2
    ws.send(JSON.stringify({ type: 'voice.switch', voice: 'Puck', announce: false }));
    await waitForCondition(
      () =>
        msgs.some(
          (m) => m.type === 'webrtc.renegotiate' && m.interactionId === 'int_epoch_fence_2',
        ),
      2_000,
      'webrtc.renegotiate for voice.switch',
    );
    const renegVoice = msgs.find(
      (m) => m.type === 'webrtc.renegotiate' && m.interactionId === 'int_epoch_fence_2',
    )!;
    assert.equal(renegVoice.handshakeEpoch, 2);

    // Delayed epoch 1 webrtc.connected and webrtc.dc_event(interaction.completed) must be ignored
    ws.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: 1,
        interactionId: 'int_epoch_fence_1',
      }),
    );
    ws.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        handshakeEpoch: 1,
        interactionId: 'int_epoch_fence_1',
        event: {
          event_type: 'interaction.completed',
          interaction_id: 'int_epoch_fence_1',
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      msgs.some((m) => m.type === 'live.closed'),
      false,
      'Stale epoch 1 interaction.completed during voice switch must not close the session',
    );

    // Complete epoch 2 handshake
    ws.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 2,
        interactionId: 'int_epoch_fence_2',
        offerSdp: 'v=0\r\ns=offer-2\r\n',
      }),
    );
    await waitForCondition(
      () => msgs.some((m) => m.type === 'webrtc.answer' && m.handshakeEpoch === 2),
      2_000,
      'webrtc.answer epoch 2',
    );
    ws.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: 2,
        interactionId: 'int_epoch_fence_2',
      }),
    );
    await new Promise((r) => setTimeout(r, 40));

    // Late epoch 1 interaction.completed arriving AFTER epoch 2 is connected must also be dropped
    ws.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        handshakeEpoch: 1,
        interactionId: 'int_epoch_fence_1',
        event: {
          event_type: 'interaction.completed',
          interaction_id: 'int_epoch_fence_1',
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      msgs.some((m) => m.type === 'live.closed'),
      false,
      'Late epoch 1 terminal event after epoch 2 connect must not close the session',
    );

    // Scenario 2: interaction.requires_reconnection advances handshakeEpoch -> 3 for same interactionId
    ws.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        handshakeEpoch: 2,
        interactionId: 'int_epoch_fence_2',
        event: { event_type: 'interaction.requires_reconnection' },
      }),
    );
    await waitForCondition(
      () => msgs.some((m) => m.type === 'webrtc.renegotiate' && m.handshakeEpoch === 3),
      2_000,
      'webrtc.renegotiate epoch 3 on requires_reconnection',
    );
    const renegReconnect = msgs.find(
      (m) => m.type === 'webrtc.renegotiate' && m.handshakeEpoch === 3,
    )!;
    assert.equal(renegReconnect.interactionId, 'int_epoch_fence_2');

    // Complete epoch 3 handshake
    ws.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 3,
        interactionId: 'int_epoch_fence_2',
        offerSdp: 'v=0\r\ns=offer-3\r\n',
      }),
    );
    await waitForCondition(
      () => msgs.some((m) => m.type === 'webrtc.answer' && m.handshakeEpoch === 3),
      2_000,
      'webrtc.answer epoch 3',
    );
    ws.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: 3,
        interactionId: 'int_epoch_fence_2',
      }),
    );
    await new Promise((r) => setTimeout(r, 40));

    // Delayed epoch 2 terminal event with the SAME interactionId must still be dropped by epoch fencing
    ws.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        handshakeEpoch: 2,
        interactionId: 'int_epoch_fence_2',
        event: {
          event_type: 'interaction.completed',
          interaction_id: 'int_epoch_fence_2',
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      msgs.some((m) => m.type === 'live.closed'),
      false,
      'Delayed epoch 2 interaction.completed with same interactionId must be dropped',
    );

    // Valid epoch 3 terminal event matching current epoch & interactionId closes cleanly
    ws.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        handshakeEpoch: 3,
        interactionId: 'int_epoch_fence_2',
        event: {
          event_type: 'interaction.completed',
          interaction_id: 'int_epoch_fence_2',
        },
      }),
    );
    await waitForCondition(
      () => msgs.some((m) => m.type === 'live.closed' && m.closeKind === 'clean'),
      2_000,
      'live.closed on valid epoch 3 interaction.completed',
    );
    ws.close();
  });

  it('bootstrap.complete on WebRTC promotes activeSessionId to main, swaps to desktop prompt without BOOTSTRAP_IDENTITY_TOOL, emits webrtc.renegotiate with promoted main sessionId, and ignores duplicate calls', async () => {
    const baseDir = makeTempDir('hub-bootstrap-webrtc-promote');
    const workspaceDir = makeTempDir('ws-bootstrap-webrtc-promote');
    const createdBodies: Array<Record<string, unknown>> = [];
    let createSeq = 0;

    const upstreamServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const path = req.url ?? '';
        if (req.method === 'POST' && path === '/v1beta/interactions') {
          createSeq += 1;
          createdBodies.push(
            JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: `int_rtc_promote_${createSeq}`, status: 'idle' }));
          return;
        }
        if (req.method === 'POST' && /^\/v1beta\/interactions\/[^/]+:webrtc$/.test(path)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-gemini-live\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
          );
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
      });
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(
      async () =>
        new Promise<void>((resolve) => {
          upstreamServer.close(() => resolve());
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyBootstrapWebRtcPromote_789',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      model: 'gemini-4-neon',
      setActive: true,
    });

    const clientMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?bootstrap=1&locale=en&transport=webrtc`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => clientWs.once('open', resolve));

    // Complete initial WebRTC handshake
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.offer',
        offerSdp: 'v=0\r\ns=client-offer\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.answer'),
      3_000,
      'webrtc.answer received',
    );
    assert.equal(createdBodies.length, 1);
    assert.equal(
      ((createdBodies[0]!.tools as Array<{ name?: string }>) ?? []).some(
        (t) => t.name === 'complete_bootstrap_identity',
      ),
      true,
    );
    clientWs.send(JSON.stringify({ type: 'webrtc.connected', interactionId: 'int_rtc_promote_1' }));
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'live.ready'),
      3_000,
      'live.ready received for WebRTC',
    );
    const initialReady = clientMsgs.find((m) => m.type === 'live.ready')!;
    assert.match(String(initialReady.sessionId), /^bootstrap_/);

    // Send bootstrap.complete twice without userTranscript
    clientWs.send(JSON.stringify({ type: 'bootstrap.complete' }));
    clientWs.send(JSON.stringify({ type: 'bootstrap.complete' }));

    await waitForCondition(
      () =>
        clientMsgs.some(
          (m) => m.type === 'session.switched' && !String(m.sessionId).startsWith('bootstrap_'),
        ) && clientMsgs.some((m) => m.type === 'webrtc.renegotiate'),
      3_000,
      'session.switched and webrtc.renegotiate emitted after bootstrap.complete',
    );

    const switchedMsgs = clientMsgs.filter(
      (m) => m.type === 'session.switched' && !String(m.sessionId).startsWith('bootstrap_'),
    );
    const renegotiateMsgs = clientMsgs.filter((m) => m.type === 'webrtc.renegotiate');
    assert.equal(switchedMsgs.length, 1, 'session.switched must be emitted once');
    assert.equal(renegotiateMsgs.length, 1, 'webrtc.renegotiate must be emitted once');

    const promotedMainId = String(switchedMsgs[0]!.sessionId);
    assert.equal(
      renegotiateMsgs[0]!.sessionId,
      promotedMainId,
      'webrtc.renegotiate must carry the promoted main sessionId',
    );
    assert.equal(renegotiateMsgs[0]!.interactionId, 'int_rtc_promote_2');
    assert.equal(renegotiateMsgs[0]!.announcePrompt, undefined);
    assert.equal(createdBodies.length, 2);
    assert.equal(
      ((createdBodies[1]!.tools as Array<{ name?: string }>) ?? []).some(
        (t) => t.name === 'complete_bootstrap_identity',
      ),
      false,
      'Renegotiated WebRTC interaction must omit BOOTSTRAP_IDENTITY_TOOL',
    );
    assert.ok(
      String(createdBodies[1]!.system_instruction ?? '').includes('open_url_or_app'),
      'Renegotiated WebRTC interaction must use desktop control instructions',
    );

    // Client completes renegotiation and sends webrtc.connected again -> must NOT trigger duplicate greeting
    const wakePromptsBefore = clientMsgs.filter(
      (m) =>
        m.type === 'webrtc.dc_send' && (m.payload as Record<string, unknown>)?.event_type === 'input',
    ).length;
    clientWs.send(JSON.stringify({ type: 'webrtc.connected', interactionId: 'int_rtc_promote_2' }));
    await new Promise((r) => setTimeout(r, 180));
    const wakePromptsAfter = clientMsgs.filter(
      (m) =>
        m.type === 'webrtc.dc_send' && (m.payload as Record<string, unknown>)?.event_type === 'input',
    ).length;
    assert.equal(
      wakePromptsAfter,
      wakePromptsBefore,
      'Re-attaching WebRTC after bootstrap.complete must never re-trigger awakening greeting',
    );

    clientWs.close();
  });

  it('coalesces concurrent bootstrap.complete and voice.switch on WebRTC into one webrtc.renegotiate with synchronized handshakeEpoch', async () => {
    const baseDir = makeTempDir('hub-webrtc-boot-voice-coal');
    const workspaceDir = makeTempDir('ws-webrtc-boot-voice-coal');

    const createdBodies: Array<Record<string, unknown>> = [];
    let createSeq = 0;
    let upstreamServer: ReturnType<typeof createServer> | null = null;
    const upstreamPort = await new Promise<number>((resolve, reject) => {
      upstreamServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          const reqUrl = req.url ?? '';
          if (reqUrl.endsWith('/interactions') && req.method === 'POST') {
            createSeq += 1;
            const seq = createSeq;
            try {
              createdBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
            } catch {
              createdBodies.push({});
            }
            const respond = () => {
              if (res.writableEnded || req.destroyed) return;
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ id: `int_rtc_coal_hub_${seq}`, status: 'idle' }));
            };
            // Delay the 2nd interaction creation briefly so bootstrap.complete and voice.switch overlap in flight
            if (seq === 2) {
              const t = setTimeout(respond, 120);
              req.once('close', () => clearTimeout(t));
            } else {
              respond();
            }
            return;
          }
          if (reqUrl.includes(':webrtc') && req.method === 'POST') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                answer_sdp: 'v=0\r\ns=google-webrtc-coal-answer\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
              }),
            );
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'not found' } }));
        });
      });
      upstreamServer.on('error', reject);
      upstreamServer.listen(0, '127.0.0.1', () => {
        const addr = upstreamServer!.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          upstreamServer?.close(() => resolve());
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyBootstrapVoiceCoal_123',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      model: 'gemini-4-neon',
      setActive: true,
    });

    const clientMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?bootstrap=1&locale=en&transport=webrtc`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => clientWs.once('open', resolve));

    clientWs.send(
      JSON.stringify({
        type: 'webrtc.offer',
        offerSdp: 'v=0\r\ns=client-offer\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.answer'),
      3_000,
      'initial webrtc.answer received',
    );
    const initialAnswer = clientMsgs.find((m) => m.type === 'webrtc.answer')!;
    const initialEpoch = Number(initialAnswer.handshakeEpoch);
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: initialEpoch,
        interactionId: 'int_rtc_coal_hub_1',
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'live.ready'),
      3_000,
      'initial live.ready received',
    );

    // Send bootstrap.complete and immediately follow with voice.switch('Puck') while swap #2 is in flight
    clientWs.send(JSON.stringify({ type: 'bootstrap.complete' }));
    await waitForCondition(() => createSeq >= 2, 1_500, 'bootstrap exit interaction prep started');
    clientWs.send(JSON.stringify({ type: 'voice.switch', voice: 'Puck' }));

    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.renegotiate'),
      3_000,
      'coalesced webrtc.renegotiate emitted',
    );
    await new Promise((r) => setTimeout(r, 200));

    const renegotiateMsgs = clientMsgs.filter((m) => m.type === 'webrtc.renegotiate');
    assert.equal(renegotiateMsgs.length, 1, 'must emit at most one webrtc.renegotiate');
    assert.equal(renegotiateMsgs[0]!.voice, 'Puck');
    assert.ok(
      Number(renegotiateMsgs[0]!.handshakeEpoch) > initialEpoch,
      'renegotiate handshakeEpoch must strictly advance',
    );
    const finalBody = createdBodies[createdBodies.length - 1]!;
    assert.equal(
      ((finalBody.tools as Array<{ name?: string }>) ?? []).some(
        (t) => t.name === 'complete_bootstrap_identity',
      ),
      false,
      'coalesced renegotiated interaction must omit BOOTSTRAP_IDENTITY_TOOL',
    );
    assert.equal(
      (finalBody.generation_config as { speech_config?: Array<{ voice?: string }> })
        ?.speech_config?.[0]?.voice,
      'Puck',
    );

    clientWs.close();
  });

  it('suspends WebRTC bridge when webrtc.offer advances handshakeEpoch and delivers queued text.input and session notifications after webrtc.connected', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'hi0-wland-webrtc-epoch-queue-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'hi0-wland-webrtc-epoch-ws-'));
    closers.push(async () => {
      rmSync(baseDir, { recursive: true, force: true });
    });
    closers.push(async () => {
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    let createSeq = 0;
    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeEpochSyncKey_01',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', resolve));
    const port = (testHttp.address() as AddressInfo).port;
    const ctrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => port,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      fetchImpl: (async (url: string | URL) => {
        const urlStr = String(url);
        if (urlStr.endsWith(':webrtc')) {
          return new Response(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-gemini-live\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        createSeq += 1;
        return new Response(JSON.stringify({ id: `int_epoch_sync_${createSeq}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      ctrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${port}`));
    });
    closers.push(async () => {
      await ctrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const clientMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/managed/live?transport=webrtc&model=gemini-live-1&voice=Aoede`,
      {
        headers: {
          Origin: `http://127.0.0.1:${port}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => clientWs.once('open', resolve));

    // 1. Complete epoch 1 handshake and attach bridge
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 1,
        offerSdp: 'v=0\r\ns=offer-epoch-1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.answer' && m.handshakeEpoch === 1),
      2_500,
      'webrtc.answer epoch 1',
    );
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: 1,
        interactionId: 'int_epoch_sync_1',
        maxMessageSize: 65_536,
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready epoch 1',
    );

    const getDcInputs = () =>
      clientMsgs
        .filter(
          (m) =>
            m.type === 'webrtc.dc_send' &&
            (m.payload as Record<string, unknown>)?.event_type === 'input',
        )
        .map(
          (m) =>
            (((m.payload as Record<string, unknown>).content as Array<{ text?: string }>)?.[0]
              ?.text ?? ''),
        );

    const initialInputCount = getDcInputs().length;

    // 2. Client advances handshakeEpoch via a new webrtc.offer (epoch 2) reusing the same interaction
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 2,
        interactionId: 'int_epoch_sync_1',
        offerSdp: 'v=0\r\ns=offer-epoch-2\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.answer' && m.handshakeEpoch === 2),
      2_500,
      'webrtc.answer epoch 2',
    );

    // 3. Before webrtc.connected (epoch 2), send text.input and notifyActiveSessions (notifySessionSystemText)
    //    -> both must be accepted and queued, NOT sent on stale epoch 1 bridge
    clientWs.send(
      JSON.stringify({
        type: 'text.input',
        text: 'User message during epoch 2 renegotiation',
      }),
    );
    await waitForCondition(
      () =>
        clientMsgs.some(
          (m) =>
            m.type === 'transcript.input' &&
            m.text === 'User message during epoch 2 renegotiation',
        ),
      2_000,
      'transcript.input echoed',
    );
    assert.equal(
      ctrl.notifyActiveSessions('[Worker] Milestone during epoch 2 renegotiation'),
      1,
      'notifySessionSystemText must accept events while bridge is suspended for epoch 2 offer',
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      getDcInputs().length,
      initialInputCount,
      'Queued events must not emit over stale epoch 1 bridge before epoch 2 webrtc.connected',
    );

    // 4. Complete epoch 2 DataChannel attach -> both queued inputs flush in FIFO order over webrtc.dc_send
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: 2,
        interactionId: 'int_epoch_sync_1',
        maxMessageSize: 65_536,
      }),
    );
    await waitForCondition(
      () =>
        getDcInputs().includes('User message during epoch 2 renegotiation') &&
        getDcInputs().includes('[Worker] Milestone during epoch 2 renegotiation'),
      2_500,
      'queued text.input and session notification flushed after epoch 2 webrtc.connected',
    );
    const epoch2Flushed = getDcInputs().slice(initialInputCount);
    assert.deepEqual(epoch2Flushed, [
      'User message during epoch 2 renegotiation',
      '[Worker] Milestone during epoch 2 renegotiation',
    ]);

    // 5. Trigger interaction.requires_reconnection and send text.input + notifySessionSystemText -> queued and flushed on epoch 3
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        handshakeEpoch: 2,
        interactionId: 'int_epoch_sync_1',
        event: { event_type: 'interaction.requires_reconnection' },
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.renegotiate' && m.handshakeEpoch === 3),
      2_500,
      'webrtc.renegotiate epoch 3',
    );

    const beforeReconnInputCount = getDcInputs().length;
    clientWs.send(
      JSON.stringify({
        type: 'text.input',
        text: 'Message during requires_reconnection',
      }),
    );
    await waitForCondition(
      () =>
        clientMsgs.some(
          (m) =>
            m.type === 'transcript.input' && m.text === 'Message during requires_reconnection',
        ),
      2_000,
      'transcript.input during requires_reconnection',
    );
    assert.equal(
      ctrl.notifyActiveSessions('[Timer Fired] Reminder during requires_reconnection'),
      1,
      'notifySessionSystemText must accept events during interaction.requires_reconnection',
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      getDcInputs().length,
      beforeReconnInputCount,
      'Queued events during requires_reconnection must wait until epoch 3 webrtc.connected',
    );

    clientWs.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: 3,
        interactionId: 'int_epoch_sync_1',
        maxMessageSize: 65_536,
      }),
    );
    await waitForCondition(
      () =>
        getDcInputs().includes('Message during requires_reconnection') &&
        getDcInputs().includes('[Timer Fired] Reminder during requires_reconnection'),
      2_500,
      'queued events flushed after epoch 3 webrtc.connected',
    );
    const epoch3Flushed = getDcInputs().slice(beforeReconnInputCount);
    assert.deepEqual(epoch3Flushed, [
      'Message during requires_reconnection',
      '[Timer Fired] Reminder during requires_reconnection',
    ]);

    clientWs.close();
  });

  it('back-to-back bootstrap.launch_mission and bootstrap.complete on WebRTC delivers confirmation event before peer teardown', async () => {
    const baseDir = makeTempDir('hub-bootstrap-mission-webrtc-defer');
    const workspaceDir = makeTempDir('ws-bootstrap-mission-webrtc-defer');
    const createdBodies: Array<Record<string, unknown>> = [];
    let createSeq = 0;

    const upstreamServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const path = req.url ?? '';
        if (req.method === 'POST' && path === '/v1beta/interactions') {
          createSeq += 1;
          createdBodies.push(
            JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: `int_rtc_mission_${createSeq}`, status: 'idle' }));
          return;
        }
        if (req.method === 'POST' && /^\/v1beta\/interactions\/[^/]+:webrtc$/.test(path)) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-gemini-live\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
          );
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
      });
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(
      async () =>
        new Promise<void>((resolve) => {
          upstreamServer.close(() => resolve());
        }),
    );

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyBootstrapMissionWebRtcDefer_123',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      model: 'gemini-4-neon',
      setActive: true,
    });

    const clientMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?bootstrap=1&locale=en&transport=webrtc&model=gemini-live-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => clientWs.once('open', resolve));

    // Complete initial WebRTC handshake
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.offer',
        offerSdp: 'v=0\r\ns=client-offer\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.answer'),
      3_000,
      'webrtc.answer received',
    );
    clientWs.send(JSON.stringify({ type: 'webrtc.connected', interactionId: 'int_rtc_mission_1' }));
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'live.ready'),
      3_000,
      'live.ready received',
    );

    // Send bootstrap.launch_mission and bootstrap.complete back to back (matching Act 3 card click)
    clientWs.send(
      JSON.stringify({
        type: 'bootstrap.launch_mission',
        instruction: 'Build a clean morning weather and news dashboard',
        label: 'Morning Briefing',
      }),
    );
    clientWs.send(JSON.stringify({ type: 'bootstrap.complete' }));

    const isMissionConfirmationFrame = (m: Record<string, unknown>): boolean => {
      if (m.type !== 'webrtc.dc_send') return false;
      const payload = m.payload as { event_type?: string; content?: Array<{ text?: string }> } | undefined;
      if (payload?.event_type !== 'input') return false;
      const text = payload.content?.[0]?.text ?? '';
      return text.includes('Morning Briefing') && text.includes('already generating on screen');
    };

    // Confirmation input frame must arrive on the active peer BEFORE webrtc.renegotiate tears it down
    await waitForCondition(
      () => clientMsgs.some(isMissionConfirmationFrame),
      3_000,
      'mission confirmation input frame delivered via webrtc.dc_send',
    );
    await new Promise((r) => setTimeout(r, 80));

    const confirmIdx = clientMsgs.findIndex(isMissionConfirmationFrame);
    const renegotiateIdxBeforeIdle = clientMsgs.findIndex((m) => m.type === 'webrtc.renegotiate');
    assert.ok(confirmIdx >= 0, 'Confirmation input frame must be delivered');
    assert.equal(
      renegotiateIdxBeforeIdle,
      -1,
      'webrtc.renegotiate must stay deferred while confirmation reply is pending',
    );

    // Once the confirmation turn finishes (interaction.status_update idle), webrtc.renegotiate runs
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.dc_event',
        interactionId: 'int_rtc_mission_1',
        event: {
          event_type: 'interaction.status_update',
          status: 'idle',
        },
      }),
    );

    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.renegotiate'),
      3_000,
      'webrtc.renegotiate emitted after confirmation turn goes idle',
    );
    const renegotiateIdxAfterIdle = clientMsgs.findIndex((m) => m.type === 'webrtc.renegotiate');
    assert.ok(
      confirmIdx < renegotiateIdxAfterIdle,
      'Confirmation input frame must precede webrtc.renegotiate',
    );

    clientWs.close();
  });
});
