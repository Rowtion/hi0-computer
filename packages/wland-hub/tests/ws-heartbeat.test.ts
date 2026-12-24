import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createHubServer } from '../src/server.ts';

function connectWs(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  ws: WebSocket;
  nextJson: (predicate?: (msg: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate?: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
    }> = [];

    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        const idx = waiters.findIndex((w) => !w.predicate || w.predicate(parsed));
        if (idx >= 0) {
          const [waiter] = waiters.splice(idx, 1);
          waiter!.resolve(parsed);
        } else {
          queue.push(parsed);
        }
      } catch {
        // Ignore non-JSON frames
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        nextJson: (predicate, timeoutMs = 3_000) => {
          const queuedIdx = queue.findIndex((m) => !predicate || predicate(m));
          if (queuedIdx >= 0) {
            return Promise.resolve(queue.splice(queuedIdx, 1)[0]!);
          }
          return new Promise<Record<string, unknown>>((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error('Timed out waiting for WebSocket JSON message'));
            }, timeoutMs);
            waiters.push({
              predicate,
              resolve: (msg) => {
                clearTimeout(timer);
                res(msg);
              },
            });
          });
        },
        close: () => {
          try {
            ws.close();
          } catch {
            // Ignore
          }
        },
      });
    });

    ws.once('error', reject);
  });
}

test('Hub /ws/control (session and read-only viewer) and /ws/activity reply with pong to client ping frames without error', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-heartbeat-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmpDir,
    baseDataDir: tmpDir,
  });

  try {
    // 1. /ws/control with full session auth
    const controlConn = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );
    try {
      const initial = await controlConn.nextJson((m) => m.type === 'session.state');
      assert.equal(initial.type, 'session.state');

      const ts = 1735000000001;
      const pongPromise = controlConn.nextJson((m) => m.type === 'pong' || m.type === 'error');
      controlConn.ws.send(JSON.stringify({ type: 'ping', ts }));
      const reply = await pongPromise;
      assert.equal(reply.type, 'pong');
      assert.equal(reply.ts, ts);
    } finally {
      controlConn.close();
    }

    // 2. /ws/control with read-only viewerToken
    const roUserRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      },
      body: JSON.stringify({
        id: 'ro-heartbeat',
        displayName: 'RO Heartbeat Viewer',
        trustLevel: 'readonly',
      }),
    });
    assert.equal(roUserRes.status, 200);
    const roUserJson = (await roUserRes.json()) as { token: string };

    const initRes = await fetch(`${hub.url}/mcp?user=ro-heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roUserJson.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity', version: '1.0.0' },
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
            },
          },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const roSid = initRes.headers.get('mcp-session-id') ?? '';
    assert.ok(roSid.length > 0);

    const grantRes = await fetch(`${hub.url}/mcp?user=ro-heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${roUserJson.token}`,
        'Mcp-Session-Id': roSid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    assert.equal(grantRes.status, 200);
    const grantBody = (await grantRes.json()) as {
      result: { _meta?: { 'hi0/viewer'?: { token: string; canControl?: boolean } } };
    };
    const roViewer = grantBody.result._meta?.['hi0/viewer'];
    assert.ok(roViewer?.token);
    assert.equal(roViewer?.canControl, false);

    const roConn = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?viewerToken=${encodeURIComponent(roViewer.token)}`,
      { Origin: hub.url },
    );
    try {
      await roConn.nextJson((m) => m.type === 'session.state');

      const roTs = 1735000000002;
      const roPongPromise = roConn.nextJson((m) => m.type === 'pong' || m.type === 'error');
      roConn.ws.send(JSON.stringify({ type: 'ping', ts: roTs }));
      const roReply = await roPongPromise;
      assert.equal(roReply.type, 'pong');
      assert.equal(roReply.ts, roTs);

      // Verify read-only viewer still cannot send desktop control commands
      const errPromise = roConn.nextJson((m) => m.type === 'error');
      roConn.ws.send(JSON.stringify({ type: 'control.takeover', clientId: 'ro-test' }));
      const errReply = await errPromise;
      assert.match(String(errReply.message ?? ''), /read-only/i);
    } finally {
      roConn.close();
    }

    // 3. /ws/activity with session auth
    const activityConn = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/activity?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );
    try {
      const actTs = 1735000000003;
      const actPongPromise = activityConn.nextJson((m) => m.type === 'pong' || m.type === 'error');
      activityConn.ws.send(JSON.stringify({ type: 'ping', ts: actTs }));
      const actReply = await actPongPromise;
      assert.equal(actReply.type, 'pong');
      assert.equal(actReply.ts, actTs);
    } finally {
      activityConn.close();
    }
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
