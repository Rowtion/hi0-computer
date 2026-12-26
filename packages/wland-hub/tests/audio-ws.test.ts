import assert from 'node:assert/strict';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { AudioMux } from '../src/audio-mux.ts';
import { createHubServer } from '../src/server.ts';

function connectExpectStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error('Expected WebSocket upgrade to be rejected, but it opened'));
    });
    ws.once('error', (err) => {
      // unexpected-response fires before error on rejected upgrades
      if (!/Unexpected server response/i.test(err.message)) {
        reject(err);
      }
    });
  });
}

test('/ws/audio rejects unauthenticated (401) and cross-origin (403) upgrades', async () => {
  const hub = await createHubServer({ port: 0 });
  try {
    const wsBase = hub.url.replace('http', 'ws');

    // Missing session/viewer token -> 401
    const unauthStatus = await connectExpectStatus(`${wsBase}/ws/audio`);
    assert.equal(unauthStatus, 401);

    // Invalid token -> 401
    const badTokenStatus = await connectExpectStatus(`${wsBase}/ws/audio?sessionToken=invalid`);
    assert.equal(badTokenStatus, 401);

    // Cross-origin request -> 403 even with valid session token
    const crossOriginStatus = await connectExpectStatus(
      `${wsBase}/ws/audio?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: 'https://evil.example' },
    );
    assert.equal(crossOriginStatus, 403);
  } finally {
    await hub.close();
  }
});

test('/ws/audio forwards binary Opus frames and disconnects upstream when all viewers leave', async () => {
  const upstreamWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
  const upstreamPort = (upstreamWss.address() as AddressInfo).port;

  let upstreamConnections = 0;
  let upstreamDisconnections = 0;
  let resolveUpstreamClosed: (() => void) | null = null;
  const upstreamClosedPromise = new Promise<void>((resolve) => {
    resolveUpstreamClosed = resolve;
  });

  const sampleOpusFrame = Buffer.concat([
    Buffer.from('HI0A', 'ascii'),
    Buffer.from([1, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 20]),
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  ]);

  upstreamWss.on('connection', (sock) => {
    upstreamConnections += 1;
    sock.send(
      JSON.stringify({
        type: 'audio.config',
        channel: 'audio.desktop',
        codec: 'opus',
        sampleRate: 48000,
        channels: 2,
        frameDurationMs: 20,
      }),
    );
    sock.send(sampleOpusFrame, { binary: true });
    sock.on('close', () => {
      upstreamDisconnections += 1;
      resolveUpstreamClosed?.();
    });
  });

  const hub = await createHubServer({
    port: 0,
    upstreamAudioWsUrl: `ws://127.0.0.1:${upstreamPort}/ws`,
  });

  try {
    // No viewers connected yet -> hub must NOT open upstream connection
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(upstreamConnections, 0);

    const wsUrl = `${hub.url.replace('http', 'ws')}/ws/audio?sessionToken=${encodeURIComponent(hub.sessionToken)}`;
    const viewer = new WebSocket(wsUrl);
    viewer.binaryType = 'nodebuffer';

    const receivedTexts: string[] = [];
    const receivedBins: Buffer[] = [];

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for audio frames')), 3000);
      viewer.on('message', (data, isBinary) => {
        if (isBinary) {
          receivedBins.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
          if (receivedTexts.length >= 1 && receivedBins.length >= 1) {
            clearTimeout(timer);
            resolve();
          }
        } else {
          receivedTexts.push(data.toString('utf8'));
        }
      });
      viewer.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(upstreamConnections, 1);
    const cfg = JSON.parse(receivedTexts[0]!) as { type: string; codec: string; sampleRate: number };
    assert.equal(cfg.type, 'audio.config');
    assert.equal(cfg.codec, 'opus');
    assert.equal(cfg.sampleRate, 48000);
    assert.deepEqual(receivedBins[0], sampleOpusFrame);

    // Disconnecting the last viewer must close the upstream guest connection
    viewer.close();
    await Promise.race([
      upstreamClosedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Upstream did not close after last viewer left')), 3000),
      ),
    ]);
    assert.equal(upstreamDisconnections, 1);
  } finally {
    await hub.close();
    await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
  }
});

test('/ws/audio suppresses consecutive redundant FLAG_SILENCE frames and resumes on sound', async () => {
  const upstreamWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
  const upstreamPort = (upstreamWss.address() as AddressInfo).port;

  const makeFrame = (seq: number, flags: number, payload: number[]) => {
    const buf = Buffer.alloc(16 + payload.length);
    buf.write('HI0A', 0, 'ascii');
    buf.writeUInt8(1, 4); // version
    buf.writeUInt8(1, 5); // desktop channel
    buf.writeUInt8(1, 6); // opus codec
    buf.writeUInt8(flags, 7);
    buf.writeUInt32BE(seq, 8);
    buf.writeUInt32BE(seq * 20, 12);
    Buffer.from(payload).copy(buf, 16);
    return buf;
  };

  const f1Sound = makeFrame(1, 0x00, [0xaa, 0x01]);
  const f2Silence = makeFrame(2, 0x01, []);
  const f3SilenceDup = makeFrame(3, 0x01, []);
  const f4SilenceDup = makeFrame(4, 0x01, [0x00]);
  const f5SoundResume = makeFrame(5, 0x00, [0xbb, 0x02]);

  upstreamWss.on('connection', (sock) => {
    sock.send(f1Sound, { binary: true });
    sock.send(f2Silence, { binary: true });
    sock.send(f3SilenceDup, { binary: true });
    sock.send(f4SilenceDup, { binary: true });
    sock.send(f5SoundResume, { binary: true });
  });

  const hub = await createHubServer({
    port: 0,
    upstreamAudioWsUrl: `ws://127.0.0.1:${upstreamPort}/ws`,
  });

  try {
    const wsUrl = `${hub.url.replace('http', 'ws')}/ws/audio?sessionToken=${encodeURIComponent(hub.sessionToken)}`;
    const viewer = new WebSocket(wsUrl);
    viewer.binaryType = 'nodebuffer';

    const receivedSeqs: Array<{ seq: number; flags: number }> = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for filtered frames')), 3000);
      viewer.on('message', (data, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        receivedSeqs.push({ seq: buf.readUInt32BE(8), flags: buf.readUInt8(7) });
        if (receivedSeqs.length === 3) {
          clearTimeout(timer);
          resolve();
        }
      });
      viewer.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // Give a brief moment to verify no extra suppressed frames arrive
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(receivedSeqs, [
      { seq: 1, flags: 0x00 },
      { seq: 2, flags: 0x01 },
      { seq: 5, flags: 0x00 },
    ]);
    viewer.close();
  } finally {
    await hub.close();
    await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
  }
});

async function waitForAudioCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for AudioMux condition`);
    }
    await new Promise<void>((r) => setTimeout(r, 10));
  }
}

test('AudioMux enforces handshakeTimeout against a stalled upstream TCP server', async () => {
  let closedServerSockets = 0;
  const acceptedSockets: net.Socket[] = [];
  const stalledServer = net.createServer((socket) => {
    acceptedSockets.push(socket);
    socket.resume();
    socket.once('close', () => {
      closedServerSockets += 1;
    });
  });
  await new Promise<void>((r) => stalledServer.listen(0, '127.0.0.1', r));
  const stalledPort = (stalledServer.address() as AddressInfo).port;

  const mux = new AudioMux({
    upstreamWsUrl: `ws://127.0.0.1:${stalledPort}/ws`,
    handshakeTimeoutMs: 80,
  });

  const frontWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as AddressInfo).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws));

  const viewer = new WebSocket(`ws://127.0.0.1:${frontPort}`);
  try {
    await new Promise<void>((resolve) => viewer.once('open', resolve));
    const t0 = Date.now();
    await waitForAudioCondition(() => closedServerSockets >= 1, 1500);
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 1500, `AudioMux handshake timeout should abort promptly, took ${elapsedMs}ms`);
    assert.equal(mux.hasUpstreamConnection, false, 'Timed-out upstream must not remain connected');
  } finally {
    viewer.terminate();
    mux.close();
    for (const s of acceptedSockets) s.destroy();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => stalledServer.close(() => r()));
  }
});

test('AudioMux clears stale lastConfigText across disconnect and reconnect', async () => {
  let upstreamSockets: WebSocket[] = [];
  let sendConfigOnConnect = true;
  let currentConfig = JSON.stringify({ type: 'audio.config', codec: 'opus', sampleRate: 48000 });

  const upstreamWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => upstreamWss.once('listening', r));
  const upstreamPort = (upstreamWss.address() as AddressInfo).port;

  upstreamWss.on('connection', (sock) => {
    upstreamSockets.push(sock);
    if (sendConfigOnConnect) {
      sock.send(currentConfig);
    }
  });

  const mux = new AudioMux({
    upstreamWsUrl: `ws://127.0.0.1:${upstreamPort}/ws`,
  });

  const frontWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as AddressInfo).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws));

  const viewer1 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
  let viewer2: WebSocket | null = null;
  let viewer3: WebSocket | null = null;
  try {
    // 1. Viewer 1 receives initial config v1
    const v1Config = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for v1 config')), 2000);
      viewer1.once('message', (d) => {
        clearTimeout(timer);
        resolve(d.toString('utf8'));
      });
    });
    assert.equal(JSON.parse(v1Config).sampleRate, 48000);

    // 2. Upstream drops (onUpstreamDown) -> lastConfigText must be cleared
    sendConfigOnConnect = false;
    upstreamSockets[0]!.terminate();
    await waitForAudioCondition(() => !mux.hasUpstreamConnection);

    // Attach viewer 2 while upstream is down / before fresh config arrives -> must NOT receive stale v1 config
    const v2Messages: string[] = [];
    viewer2 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    viewer2.on('message', (d) => v2Messages.push(d.toString('utf8')));
    await new Promise<void>((resolve) => viewer2!.once('open', resolve));
    await new Promise<void>((r) => setTimeout(r, 80));
    assert.deepEqual(v2Messages, [], 'Late-joining viewer must not receive stale config after onUpstreamDown');

    // 3. After upstream reconnects and sends fresh config v2, viewers receive v2
    await waitForAudioCondition(() => upstreamSockets.length >= 2);
    currentConfig = JSON.stringify({ type: 'audio.config', codec: 'opus', sampleRate: 24000 });
    upstreamSockets[1]!.send(currentConfig);
    await waitForAudioCondition(() => v2Messages.length >= 1);
    assert.equal(JSON.parse(v2Messages[0]!).sampleRate, 24000);

    // 4. All viewers disconnect (disconnectUpstream) -> lastConfigText must also be cleared
    viewer1.close();
    viewer2.close();
    await waitForAudioCondition(() => mux.viewerCount === 0 && !mux.hasUpstreamConnection);

    const v3Messages: string[] = [];
    viewer3 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    viewer3.on('message', (d) => v3Messages.push(d.toString('utf8')));
    await new Promise<void>((resolve) => viewer3!.once('open', resolve));
    await new Promise<void>((r) => setTimeout(r, 80));
    assert.deepEqual(v3Messages, [], 'Viewer joining after disconnectUpstream must not receive stale config');
  } finally {
    viewer1.terminate();
    viewer2?.terminate();
    viewer3?.terminate();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => upstreamWss.close(() => r()));
  }
});

test('AudioMux.setUpstreamWsUrl cancels reconnect backoff and reconnects immediately', async () => {
  // Reserve and close a port so initial connectUpstream fails and enters reconnect backoff
  const closedServer = net.createServer();
  await new Promise<void>((r) => closedServer.listen(0, '127.0.0.1', r));
  const deadPort = (closedServer.address() as AddressInfo).port;
  await new Promise<void>((r) => closedServer.close(() => r()));

  // Live replacement upstream
  const liveWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => liveWss.once('listening', r));
  const livePort = (liveWss.address() as AddressInfo).port;
  liveWss.on('connection', (sock) => {
    sock.send(JSON.stringify({ type: 'audio.config', codec: 'opus', sampleRate: 48000, source: 'new-url' }));
  });

  const mux = new AudioMux({
    upstreamWsUrl: `ws://127.0.0.1:${deadPort}/ws`,
  });

  const frontWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as AddressInfo).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws));

  const viewer = new WebSocket(`ws://127.0.0.1:${frontPort}`);
  try {
    await new Promise<void>((resolve) => viewer.once('open', resolve));

    // Wait until initial connection fails and mux enters backoff (upstream === null, reconnectTimer !== null)
    const internals = mux as unknown as {
      reconnectTimer: ReturnType<typeof setTimeout> | null;
      reconnectDelayMs: number;
    };
    await waitForAudioCondition(() => !mux.hasUpstreamConnection && internals.reconnectTimer !== null);

    // Update URL during backoff: must cancel reconnectTimer, reset delay, and connect immediately
    const t0 = Date.now();
    const receivedPromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Did not reconnect immediately after setUpstreamWsUrl')), 1500);
      viewer.once('message', (d) => {
        clearTimeout(timer);
        resolve(d.toString('utf8'));
      });
    });

    mux.setUpstreamWsUrl(`ws://127.0.0.1:${livePort}/ws`);
    assert.equal(internals.reconnectTimer, null, 'Backoff reconnectTimer must be cleared on setUpstreamWsUrl');
    assert.equal(internals.reconnectDelayMs, 400, 'reconnectDelayMs must be reset to initial delay');

    const msg = await receivedPromise;
    const elapsedMs = Date.now() - t0;
    assert.equal(JSON.parse(msg).source, 'new-url');
    assert.ok(elapsedMs < 350, `Expected immediate reconnect before backoff delay, took ${elapsedMs}ms`);
  } finally {
    viewer.terminate();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => liveWss.close(() => r()));
  }
});

test('AudioMux sends dynamic auth headers and picks up rotated tokens on refreshUpstream', async () => {
  const seenAuthHeaders: Array<{ authorization?: string; launcherToken?: string; origin?: string }> = [];
  let currentToken = 'token-v1';

  const upstreamWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => upstreamWss.once('listening', r));
  const upstreamPort = (upstreamWss.address() as AddressInfo).port;

  upstreamWss.on('connection', (sock, req) => {
    seenAuthHeaders.push({
      authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      launcherToken:
        typeof req.headers['x-hi0-launcher-token'] === 'string'
          ? req.headers['x-hi0-launcher-token']
          : undefined,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
    });
    sock.send(JSON.stringify({ type: 'audio.config', tokenSeen: currentToken }));
  });

  const mux = new AudioMux({
    upstreamWsUrl: `ws://127.0.0.1:${upstreamPort}/ws`,
    getAuthHeaders: () => ({
      Authorization: `Bearer ${currentToken}`,
      'X-Hi0-Launcher-Token': currentToken,
    }),
  });

  const frontWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as AddressInfo).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws));

  const viewer = new WebSocket(`ws://127.0.0.1:${frontPort}`);
  try {
    await new Promise<void>((resolve) => viewer.once('open', resolve));
    await waitForAudioCondition(() => seenAuthHeaders.length >= 1);
    assert.deepEqual(seenAuthHeaders[0], {
      authorization: 'Bearer token-v1',
      launcherToken: 'token-v1',
      origin: undefined,
    });

    // Simulate VM restart rotating the launcher token
    currentToken = 'token-v2';
    mux.refreshUpstream();
    await waitForAudioCondition(() => seenAuthHeaders.length >= 2);
    assert.deepEqual(seenAuthHeaders[1], {
      authorization: 'Bearer token-v2',
      launcherToken: 'token-v2',
      origin: undefined,
    });
  } finally {
    viewer.terminate();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => upstreamWss.close(() => r()));
  }
});

test('createHubServer forwards VM launcher auth headers to upstream audio WebSocket', async () => {
  const seenHeaders: Array<{ authorization?: string; launcherToken?: string; origin?: string }> = [];
  const upstreamWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => upstreamWss.once('listening', r));
  const upstreamPort = (upstreamWss.address() as AddressInfo).port;

  upstreamWss.on('connection', (sock, req) => {
    seenHeaders.push({
      authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      launcherToken:
        typeof req.headers['x-hi0-launcher-token'] === 'string'
          ? req.headers['x-hi0-launcher-token']
          : undefined,
      origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
    });
    sock.send(JSON.stringify({ type: 'audio.config', codec: 'opus' }));
  });

  const mockVmStatus = {
    vmName: 'test-vm',
    image: 'hi0-computer:test',
    vmRunning: true,
    waylandReady: true,
    workspaceDir: '/tmp/hi0-test',
    apps: [],
    windows: [],
    runtime: 'docker' as const,
  };

  const hub = await createHubServer({
    port: 0,
    upstreamAudioWsUrl: `ws://127.0.0.1:${upstreamPort}/ws`,
    vm: {
      status: async () => mockVmStatus,
      ensureRunning: async () => mockVmStatus,
      launchApp: async () => ({ ok: true }),
      reset: async () => mockVmStatus,
      getLauncherAuthHeaders: () => ({ 'X-Hi0-Launcher-Token': 'hub-session-token-xyz' }),
    },
  });

  try {
    const wsUrl = `${hub.url.replace('http', 'ws')}/ws/audio?sessionToken=${encodeURIComponent(hub.sessionToken)}`;
    const viewer = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for config')), 3000);
      viewer.once('message', () => {
        clearTimeout(timer);
        resolve();
      });
      viewer.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.deepEqual(seenHeaders[0], {
      authorization: 'Bearer hub-session-token-xyz',
      launcherToken: 'hub-session-token-xyz',
      origin: undefined,
    });
    viewer.close();
  } finally {
    await hub.close();
    await new Promise<void>((r) => upstreamWss.close(() => r()));
  }
});
