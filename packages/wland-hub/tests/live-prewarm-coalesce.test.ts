import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-live-prewarm-${prefix}-`));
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
      await Promise.resolve(fn()).catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Managed live prewarm warmup probe coalescing & ticket-first connect', () => {
  it('prewarmLiveSession sends exactly one upstream HEAD probe on a cold pool without aborting it', async () => {
    let headCalls = 0;
    let headAborts = 0;
    let createCalls = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        headCalls += 1;
        init?.signal?.addEventListener('abort', () => {
          headAborts += 1;
        });
        await new Promise((resolve) => setTimeout(resolve, 35));
        if (init?.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        return new Response(null, { status: 200 });
      }
      if (method === 'POST' && url.endsWith('/interactions')) {
        createCalls += 1;
        return new Response(JSON.stringify({ id: `int_prewarm_${createCalls}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const controller = createManagedLiveWebSocketController({
      host: {
        listSessions: () => ({ sessions: [{ id: 'sess_main', sessionKind: 'main' }] }),
        getSession: () => null,
        getLiveExecutionSnapshot: () => ({
          sessionId: 'sess_main',
          isRunning: false,
          recentMessages: [],
        }),
        resolveLiveVoiceCredentials: () => ({
          apiKey: 'AIzaSyPrewarmSingleHeadKey_01',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        }),
      } as unknown as Parameters<typeof createManagedLiveWebSocketController>[0]['host'],
      arbiter: {
        getState: () => ({ mode: 'auto' }),
      } as unknown as Parameters<typeof createManagedLiveWebSocketController>[0]['arbiter'],
      getServerPort: () => 0,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      fetchImpl: fetchMock,
    });
    closers.push(() => controller.close());

    const result = await controller.prewarmLiveSession({ bootstrap: true });
    assert.equal(result.ok, true);
    assert.equal(result.warmed, true);
    assert.equal(result.interactionPrecreated, true);
    assert.equal(headCalls, 1, 'Cold prewarmLiveSession must send exactly one upstream HEAD probe');
    assert.equal(headAborts, 0, 'prewarmLiveSession must never abort its own warmup HEAD probe');
    assert.equal(createCalls, 1, 'prewarmLiveSession must create exactly one prewarmed ticket');
  });

  it('prewarmed WebRTC connect consumes ticket without calling getLiveExecutionSnapshot or hostBrowser.cdpTargets', async () => {
    const baseDir = makeTempDir('ticket-hit-skip');
    const workspaceDir = makeTempDir('ticket-hit-skip-work');
    let headCount = 0;
    let createCount = 0;
    const webrtcExchangedIds: string[] = [];

    const upstreamServer = createServer((req, res) => {
      const path = req.url ?? '';
      if (req.method === 'HEAD' && (path === '/v1beta' || path === '/v1beta/')) {
        headCount += 1;
        res.writeHead(200);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        if (req.method === 'POST' && path === '/v1beta/interactions') {
          createCount += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: `int_prewarm_skip_${createCount}`, status: 'idle' }));
          return;
        }
        if (req.method === 'POST' && path.endsWith(':webrtc')) {
          const idMatch = path.match(/\/interactions\/([^:]+):webrtc$/);
          if (idMatch?.[1]) webrtcExchangedIds.push(idMatch[1]);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ answer_sdp: 'v=0\r\ns=skip-answer\r\n' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => new Promise<void>((r) => upstreamServer.close(() => r())));

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSySkipMetadataKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    // 1. Prewarm a non-bootstrap session
    const prewarmRes = await fetch(`http://127.0.0.1:${hub.port}/api/managed/live/prewarm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${hub.sessionToken}`,
      },
      body: JSON.stringify({ bootstrap: false }),
    });
    assert.equal(prewarmRes.status, 200);
    const prewarmJson = (await prewarmRes.json()) as {
      ok: boolean;
      warmed: boolean;
      interactionPrecreated: boolean;
    };
    assert.equal(prewarmJson.ok, true);
    assert.equal(prewarmJson.warmed, true);
    assert.equal(prewarmJson.interactionPrecreated, true);
    assert.equal(headCount, 1, 'Prewarm must send exactly 1 HEAD probe');
    assert.equal(createCount, 1, 'Prewarm must create exactly 1 ticket');

    // 2. Instrument getLiveExecutionSnapshot before WebRTC connect
    let snapshotCallsOnConnect = 0;
    const origGetSnapshot = hub.managedAgentHost.getLiveExecutionSnapshot.bind(hub.managedAgentHost);
    hub.managedAgentHost.getLiveExecutionSnapshot = (...args) => {
      snapshotCallsOnConnect += 1;
      return origGetSnapshot(...args);
    };

    const clientMsgs: Record<string, unknown>[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc`, {
      headers: {
        Origin: `http://127.0.0.1:${hub.port}`,
        Authorization: `Bearer ${hub.sessionToken}`,
      },
    });
    closers.push(() => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    });
    ws.on('message', (d, bin) => {
      if (!bin) clientMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'webrtc.offer', offerSdp: 'v=0\r\ns=offer-hit\r\n' }));
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.answer'),
      2_000,
      'webrtc.answer on ticket hit',
    );

    assert.equal(createCount, 1, 'Ticket hit must not create another upstream interaction');
    assert.deepEqual(webrtcExchangedIds, ['int_prewarm_skip_1']);
    assert.equal(
      snapshotCallsOnConnect,
      0,
      'Ticket hit must skip getLiveExecutionSnapshot on WebRTC connect',
    );
  });
});
