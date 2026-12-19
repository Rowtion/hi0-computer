import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { isAllowedLiveWebSocketOrigin } from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';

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

    // Wait ~1.1s so the host 1 FPS stage vision timer pushes `input.video.append` automatically
    await waitForCondition(
      () =>
        upstreamMessages.some(
          (m) => m.event_type === 'input.video.append' && m.data === tinyJpegBase64,
        ),
      2_500,
      '1 FPS host stage JPEG pushed to upstream',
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
});
