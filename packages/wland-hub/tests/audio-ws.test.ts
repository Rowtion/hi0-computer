import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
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
