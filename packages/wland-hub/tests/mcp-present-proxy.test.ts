import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';
import { InputArbiter, MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from '../src/index.js';
import {
  createMcpPresentController,
  HI0_PRESENT_TOOL_DEFINITION,
  injectHi0BridgeIntoHtml,
  McpPresentGrantStore,
} from '../src/mcp-present.js';
import { createHubServer } from '../src/server.js';
import { HI0_STUDIO_KIT_JS } from '../src/studio-kit.js';
import { HI0_PYTHON_STUDIO_SDK_SOURCE } from '../src/studio-sdk-runtime.js';

function createLocalProxyTestHarness(options: {
  wsDir: string;
  arbiter?: InputArbiter;
  launchDesktopApp?: (app: string, args: string[]) => Promise<{ ok: boolean; error?: string }>;
}) {
  const grantStore = new McpPresentGrantStore();
  let hubOrigin = 'http://127.0.0.1:0';
  let hubPort = 0;

  const devPortProxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => hubPort,
    openTunnel: async (guestPort) => {
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port: guestPort }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  const readJsonBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  };

  const ctrl = createMcpPresentController({
    devPortProxy,
    grantStore,
    getWorkspaceDir: () => options.wsDir,
    getHttpOrigin: () => hubOrigin,
    readJsonBody,
    arbiter: options.arbiter,
    launchDesktopApp: options.launchDesktopApp,
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', hubOrigin);
    void ctrl.handleHttpProxyRequest(req, res, url).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.writeHead(404);
        res.end('Not Found');
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', hubOrigin);
    void ctrl.handleWsUpgrade(req, socket, head, url).then((handled) => {
      if (!handled) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
    });
  });

  return {
    grantStore,
    devPortProxy,
    ctrl,
    server,
    async start(): Promise<{ port: number; origin: string }> {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      hubPort = (server.address() as net.AddressInfo).port;
      hubOrigin = `http://127.0.0.1:${hubPort}`;
      return { port: hubPort, origin: hubOrigin };
    },
    async close(): Promise<void> {
      ctrl.dispose();
      await devPortProxy.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test('P0-1: frame proxy enforces CSP sandbox + Referrer-Policy: no-referrer and blocks wildcard/hostile CORS reflection', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-present-csp-'));
  const backend = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head></head><body><h1>Studio</h1></body></html>');
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = (backend.address() as net.AddressInfo).port;

  const harness = createLocalProxyTestHarness({ wsDir });
  const { origin } = await harness.start();

  try {
    const presentRes = await harness.ctrl.handlePresentToolCall(
      { title: 'Secure Studio', app: { port: backendPort, path: '/' } },
      { sessionKey: 'sess-csp', userId: 'u1' },
    );
    const meta = presentRes._meta?.['hi0/present'] as { token: string; frameUrl: string };
    assert.ok(meta?.token);

    // 1. Top-level navigation (no Origin header): MUST emit CSP sandbox + Referrer-Policy: no-referrer, and NO wildcard ACAO
    const topRes = await fetch(meta.frameUrl);
    assert.equal(topRes.status, 200);
    assert.equal(
      topRes.headers.get('content-security-policy'),
      'sandbox allow-scripts allow-forms allow-downloads',
    );
    assert.equal(topRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(topRes.headers.get('access-control-allow-origin'), null);

    // 2. Built-in /__hi0/studio.css and 403 invalid-token responses ALSO carry CSP sandbox + no-referrer
    const cssRes = await fetch(`${origin}/api/mcp-app-proxy/frame/${meta.token}/__hi0/studio.css`);
    assert.equal(cssRes.status, 200);
    assert.equal(
      cssRes.headers.get('content-security-policy'),
      'sandbox allow-scripts allow-forms allow-downloads',
    );
    assert.equal(cssRes.headers.get('referrer-policy'), 'no-referrer');

    const badTokenRes = await fetch(`${origin}/api/mcp-app-proxy/frame/forged_00000000000000000000/`);
    assert.equal(badTokenRes.status, 403);
    assert.equal(
      badTokenRes.headers.get('content-security-policy'),
      'sandbox allow-scripts allow-forms allow-downloads',
    );
    assert.equal(badTokenRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(badTokenRes.headers.get('access-control-allow-origin'), null);

    // 3. Cross-origin fetch from evil origin or wrong localhost port MUST be rejected with 403 and zero ACAO reflection
    for (const evilOrigin of ['https://evil.example.com', 'http://localhost:3000']) {
      const evilFrame = await fetch(meta.frameUrl, { headers: { Origin: evilOrigin } });
      assert.equal(evilFrame.status, 403);
      assert.equal(evilFrame.headers.get('access-control-allow-origin'), null);

      const evilHealth = await fetch(`${origin}/api/mcp-app-proxy/health`, {
        headers: { Origin: evilOrigin, 'X-Hi0-Present-Token': meta.token },
      });
      assert.equal(evilHealth.status, 403);
      assert.equal(evilHealth.headers.get('access-control-allow-origin'), null);
    }

    // 4. writeCorsJson on /api/mcp-app-proxy/health: no Origin -> no ACAO *; Hub origin -> Hub origin; null + valid token -> null
    const noOriginHealth = await fetch(`${origin}/api/mcp-app-proxy/health`, {
      headers: { 'X-Hi0-Present-Token': meta.token },
    });
    assert.equal(noOriginHealth.status, 200);
    assert.equal(noOriginHealth.headers.get('access-control-allow-origin'), null);

    const hubOriginHealth = await fetch(`${origin}/api/mcp-app-proxy/health`, {
      headers: { Origin: origin, 'X-Hi0-Present-Token': meta.token },
    });
    assert.equal(hubOriginHealth.status, 200);
    assert.equal(hubOriginHealth.headers.get('access-control-allow-origin'), origin);

    const nullOriginHealth = await fetch(`${origin}/api/mcp-app-proxy/health`, {
      headers: { Origin: 'null', 'X-Hi0-Present-Token': meta.token },
    });
    assert.equal(nullOriginHealth.status, 200);
    assert.equal(nullOriginHealth.headers.get('access-control-allow-origin'), 'null');
  } finally {
    await harness.close();
    backend.closeAllConnections?.();
    await new Promise<void>((r) => backend.close(() => r()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('P0-1 & P0-2: handlePresentRpcToolCall enforces token/grantToken and gates open_desktop_app during HUMAN_TAKEOVER', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-present-rpc-gate-'));
  const arbiter = new InputArbiter();
  const launched: string[] = [];
  const harness = createLocalProxyTestHarness({
    wsDir,
    arbiter,
    launchDesktopApp: async (app) => {
      launched.push(app);
      return { ok: true };
    },
  });
  await harness.start();

  try {
    const pres = await harness.ctrl.handlePresentToolCall(
      { title: 'RPC Gate Studio', app: { port: 8123, path: '/' } },
      { sessionKey: 'sess-rpc', userId: 'u1' },
    );
    const meta = pres._meta?.['hi0/present'] as { token: string };
    const presId = String(pres.structuredContent.id);

    // Missing token on wake/sleep/open_desktop_app MUST fail with 403
    for (const kind of ['wake', 'sleep', 'open_desktop_app'] as const) {
      const noTok = await harness.ctrl.handlePresentRpcToolCall({ kind, payload: { app: 'chromium' } });
      assert.equal(noTok.isError, true);
      assert.equal(noTok.structuredContent.status, 403);
    }

    // Hydrate rejects forged/mismatched token even if presentationId is known
    const badHydrate = await harness.ctrl.handlePresentRpcToolCall({
      kind: 'hydrate',
      presentToken: 'forged_token_00000000000000000000',
      payload: { presentationId: presId },
    });
    assert.equal(badHydrate.isError, true);
    assert.equal(badHydrate.structuredContent.status, 403);

    // Accept `grantToken` / `token` alias on open_desktop_app in AGENT_CONTROL
    const okLaunch = await harness.ctrl.handlePresentRpcToolCall({
      kind: 'open_desktop_app',
      grantToken: meta.token,
      payload: { app: 'chromium' },
    });
    assert.equal(okLaunch.isError, false);
    assert.deepEqual(launched, ['chromium']);

    // Gate open_desktop_app during HUMAN_TAKEOVER (both locked and unlocked!)
    arbiter.takeover('human-viewer-1', { locked: false });
    const blockedRpc = await harness.ctrl.handlePresentRpcToolCall({
      kind: 'open_desktop_app',
      presentToken: meta.token,
      payload: { app: 'foot' },
    });
    assert.equal(blockedRpc.isError, true);
    assert.equal(blockedRpc.structuredContent.status, 409);
    assert.match(String(blockedRpc.structuredContent.error ?? ''), /HUMAN_IN_CONTROL/);
    assert.deepEqual(launched, ['chromium']);
  } finally {
    await harness.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('P0-4: .hi0-kit-state.json blocks symlink read/write (including dangling symlinks & ancestor symlinks) and escapes </script>', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-kit-symlink-'));
  const wsDir = join(tmp, 'workspace');
  const studioDir = join(wsDir, 'studios', 'demo');
  const outsideDir = join(tmp, 'outside');
  mkdirSync(studioDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(studioDir, 'server.py'), '# demo\n', 'utf8');

  const outsideExisting = join(outsideDir, 'victim.json');
  writeFileSync(outsideExisting, JSON.stringify({ state: { leaked: 'HOST_SECRET' } }), 'utf8');
  const outsideDangling = join(outsideDir, 'created-via-dangling.json');

  const backend = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head></head><body>ok</body></html>');
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = (backend.address() as net.AddressInfo).port;

  const harness = createLocalProxyTestHarness({ wsDir });
  const { origin } = await harness.start();

  try {
    const pres = await harness.ctrl.handlePresentToolCall(
      {
        title: 'Symlink Test Studio',
        app: { port: backendPort, path: '/', scriptPath: '/workspace/studios/demo/server.py' },
      },
      { sessionKey: 'sess-sym', userId: 'u1' },
    );
    const meta = pres._meta?.['hi0/present'] as { token: string; frameUrl: string };
    const stateFile = join(studioDir, '.hi0-kit-state.json');

    // 1. Pre-planted symlink to existing host file MUST NOT be read or overwritten
    symlinkSync(outsideExisting, stateFile);
    const readSymRes = await fetch(`${origin}/api/mcp-app-proxy/frame/${meta.token}/__hi0/state`);
    const readSymJson = (await readSymRes.json()) as { ok: boolean; data: unknown };
    assert.equal(readSymJson.data, null);

    await fetch(`${origin}/api/mcp-app-proxy/frame/${meta.token}/__hi0/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: { pwned: 'yes' } }),
    });
    assert.equal(
      readFileSync(outsideExisting, 'utf8'),
      JSON.stringify({ state: { leaked: 'HOST_SECRET' } }),
    );
    assert.equal(lstatSync(stateFile).isSymbolicLink(), true);

    // 2. Dangling symlink pointing to non-existent outside path MUST NOT create target file!
    rmSync(stateFile, { force: true });
    symlinkSync(outsideDangling, stateFile);
    const postDangling = await fetch(`${origin}/api/mcp-app-proxy/frame/${meta.token}/__hi0/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: { xss: '</script><script>alert(1)</script>' } }),
    });
    assert.equal(postDangling.status, 200);
    assert.throws(() => lstatSync(outsideDangling), /ENOENT/);

    // 3. Remove symlink -> normal atomic persistence works AND escapes </script> / < in injected HTML
    rmSync(stateFile, { force: true });
    await fetch(`${origin}/api/mcp-app-proxy/frame/${meta.token}/__hi0/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: { payload: '</script><script>alert(1)</script>' } }),
    });
    assert.equal(lstatSync(stateFile).isSymbolicLink(), false);
    assert.equal(lstatSync(stateFile).isFile(), true);

    const html = await (await fetch(meta.frameUrl)).text();
    assert.equal(html.includes('</script><script>alert(1)</script>'), false);
    assert.ok(html.includes('\\u003c/script\\u003e\\u003cscript\\u003ealert(1)\\u003c/script\\u003e'));

    const directInjected = injectHi0BridgeIntoHtml('<html><head></head><body></body></html>', '/base/', {
      initialKitState: {
        state: { tag: '</script><img src=x onerror=alert(1)>' },
        updatedAt: 1,
      },
    });
    assert.equal(directInjected.includes('</script><img'), false);
  } finally {
    await harness.close();
    backend.closeAllConnections?.();
    await new Promise<void>((r) => backend.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-2 & P1-7: frame proxy streams SSE + 206 Range + Set-Cookie + Location rewrite, aborts on disconnect, upgrades WS, and updates tool definition', async () => {
  // Verify HI0_PRESENT_TOOL_DEFINITION drops Quick Look capsule wording & documents async heavy action buttons
  assert.equal(/Quick Look capsule/i.test(HI0_PRESENT_TOOL_DEFINITION.description), false);
  assert.match(HI0_PRESENT_TOOL_DEFINITION.description, /action/i);

  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-present-stream-'));
  let sseUpstreamClosed = false;
  let releaseSseClose!: () => void;
  const sseClosedPromise = new Promise<void>((r) => {
    releaseSseClose = r;
  });

  const mediaBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8');

  const backend = http.createServer((req, res) => {
    if (req.url === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('data: chunk-1\n\n');
      req.on('close', () => {
        sseUpstreamClosed = true;
        releaseSseClose();
      });
      return;
    }
    if (req.url === '/video.mp4') {
      const range = req.headers.range;
      if (range === 'bytes=10-19') {
        const slice = mediaBytes.subarray(10, 20);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes 10-19/${mediaBytes.length}`,
          'Content-Length': slice.length,
          'Content-Disposition': 'inline; filename="clip.mp4"',
          'Set-Cookie': ['a=1; Path=/', 'b=2; HttpOnly'],
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' });
      res.end(mediaBytes);
      return;
    }
    if (req.url === '/old') {
      res.writeHead(302, { Location: '/new-step?tab=2' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Raw RFC 6455 WebSocket echo handler on /ws
  backend.on('upgrade', (req, socket) => {
    if (!req.url?.startsWith('/ws')) {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1')
      .update(`${String(key)}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    // Echo any raw bytes back over the upgraded socket for deterministic framing verification
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('ECHO:'), chunk]));
    });
    socket.on('end', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.resume();
  });

  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = (backend.address() as net.AddressInfo).port;

  const harness = createLocalProxyTestHarness({ wsDir });
  const { port: hubPort, origin } = await harness.start();

  try {
    const pres = await harness.ctrl.handlePresentToolCall(
      { title: 'Streaming Studio', app: { port: backendPort, path: '/' } },
      { sessionKey: 'sess-stream', userId: 'u1' },
    );
    const meta = pres._meta?.['hi0/present'] as { token: string };

    // 1. SSE streams first chunk immediately without waiting for upstream end, and aborts upstream on client close!
    const firstSseChunk = await new Promise<string>((resolveChunk, rejectChunk) => {
      const req = http.request(
        `${origin}/api/mcp-app-proxy/frame/${meta.token}/events`,
        { method: 'GET' },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(String(res.headers['content-type']), /^text\/event-stream/i);
          res.once('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            req.destroy();
            resolveChunk(text);
          });
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') rejectChunk(err);
      });
      req.end();
    });
    assert.match(firstSseChunk, /data: chunk-1/);
    await Promise.race([
      sseClosedPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('SSE upstream did not close on client abort')), 3000)),
    ]);
    assert.equal(sseUpstreamClosed, true);

    // 2. HTTP 206 Range request preserves Range, Content-Range, Accept-Ranges, Content-Disposition, and multi-value Set-Cookie
    const rangeRes = await fetch(`${origin}/api/mcp-app-proxy/frame/${meta.token}/video.mp4`, {
      headers: { Range: 'bytes=10-19' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 10-19/${mediaBytes.length}`);
    assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(rangeRes.headers.get('content-disposition'), 'inline; filename="clip.mp4"');
    assert.deepEqual(rangeRes.headers.getSetCookie(), ['a=1; Path=/', 'b=2; HttpOnly']);
    assert.equal(Buffer.from(await rangeRes.arrayBuffer()).toString('utf8'), 'ABCDEFGHIJ');

    // 3. Relative / root Location header on 302 redirect stays scoped inside /api/mcp-app-proxy/frame/<token>/
    const redirRes = await fetch(`${origin}/api/mcp-app-proxy/frame/${meta.token}/old`, {
      redirect: 'manual',
    });
    assert.equal(redirRes.status, 302);
    assert.equal(
      redirRes.headers.get('location'),
      `/api/mcp-app-proxy/frame/${meta.token}/new-step?tab=2`,
    );

    // 4. WebSocket upgrade over /api/mcp-app-proxy/frame/<token>/ws succeeds, while bad token returns 403
    const badWsStatus = await new Promise<string>((resolveStatus, rejectWs) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: hubPort }, () => {
        sock.write(
          'GET /api/mcp-app-proxy/frame/bad_token_000000000000/ws HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${hubPort}\r\n` +
            'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      sock.once('data', (c) => {
        resolveStatus(c.toString('latin1').split('\r\n', 1)[0] ?? '');
        sock.destroy();
      });
      sock.once('error', rejectWs);
    });
    assert.match(badWsStatus, /403/);

    const wsEcho = await new Promise<string>((resolveEcho, rejectWs) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: hubPort }, () => {
        sock.write(
          `GET /api/mcp-app-proxy/frame/${meta.token}/ws?room=1 HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${hubPort}\r\n` +
            'Origin: null\r\n' +
            'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      let buf = '';
      let sentPing = false;
      sock.on('data', (c) => {
        buf += c.toString('latin1');
        if (!sentPing && buf.includes('\r\n\r\n')) {
          assert.match(buf, /^HTTP\/1\.1 101 Switching Protocols/);
          sentPing = true;
          sock.write('PING_FRAME');
        } else if (buf.includes('ECHO:PING_FRAME')) {
          sock.destroy();
          resolveEcho(buf);
        }
      });
      sock.once('error', rejectWs);
    });
    assert.match(wsEcho, /ECHO:PING_FRAME/);
  } finally {
    await harness.close();
    backend.closeAllConnections?.();
    await new Promise<void>((r) => backend.close(() => r()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('createHubServer end-to-end WebSocket upgrade passthrough over /api/mcp-app-proxy/frame/<token>/ws', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-hub-ws-upgrade-'));
  let lastUpstreamWsUrl = '';

  const backend = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head></head><body>ok</body></html>');
  });
  backend.on('upgrade', (req, socket) => {
    lastUpstreamWsUrl = req.url ?? '';
    if (!lastUpstreamWsUrl.startsWith('/ws')) {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1')
      .update(`${String(key)}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('HUB_ECHO:'), chunk]));
    });
    socket.on('end', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.resume();
  });

  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = (backend.address() as net.AddressInfo).port;

  const devPortProxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => 0,
    openTunnel: async (guestPort: number) =>
      new Promise((resolveTunnel, rejectTunnel) => {
        const socket = net.createConnection({ host: '127.0.0.1', port: guestPort });
        socket.once('connect', () => resolveTunnel({ socket, initialData: Buffer.alloc(0) }));
        socket.once('error', rejectTunnel);
      }),
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: wsDir,
    devPortProxy,
    initialControlState: 'AGENT_CONTROL',
  });
  const hubPort = Number(new URL(hub.url).port);

  try {
    const regRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'ws-studio-agent', displayName: 'WS Studio Agent' }),
    });
    assert.equal(regRes.status, 200);

    const initRes = await fetch(`${hub.url}/mcp?user=ws-studio-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
        },
      }),
    });
    const sid = initRes.headers.get('mcp-session-id')!;
    assert.ok(sid);

    const presRes = await fetch(`${hub.url}/mcp?user=ws-studio-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'hi0_present',
          arguments: { title: 'Realtime WS Studio', app: { port: backendPort, path: '/' } },
        },
      }),
    });
    const presBody = (await presRes.json()) as {
      result: { _meta?: { 'hi0/present'?: { token: string } } };
    };
    const token = presBody.result._meta?.['hi0/present']?.token;
    assert.ok(token);

    // 1. Forged token over createHubServer WS upgrade returns 403
    const forgedStatus = await new Promise<string>((resolveStatus, rejectWs) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: hubPort }, () => {
        sock.write(
          'GET /api/mcp-app-proxy/frame/forged_000000000000000000/ws HTTP/1.1\r\n' +
            `Host: 127.0.0.1:${hubPort}\r\n` +
            'Origin: null\r\n' +
            'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      sock.once('data', (c) => {
        resolveStatus(c.toString('latin1').split('\r\n', 1)[0] ?? '');
        sock.destroy();
      });
      sock.once('error', rejectWs);
    });
    assert.match(forgedStatus, /403/);

    // 2. Cross-origin Origin header over createHubServer WS upgrade returns 403
    const crossOriginStatus = await new Promise<string>((resolveStatus, rejectWs) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: hubPort }, () => {
        sock.write(
          `GET /api/mcp-app-proxy/frame/${token}/ws HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${hubPort}\r\n` +
            'Origin: https://evil.example\r\n' +
            'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      sock.once('data', (c) => {
        resolveStatus(c.toString('latin1').split('\r\n', 1)[0] ?? '');
        sock.destroy();
      });
      sock.once('error', rejectWs);
    });
    assert.match(crossOriginStatus, /403/);

    // 3. Valid token + sandboxed Origin: null upgrades end-to-end and strips internal __hi0_theme query param
    const hubEcho = await new Promise<string>((resolveEcho, rejectWs) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: hubPort }, () => {
        sock.write(
          `GET /api/mcp-app-proxy/frame/${token}/ws?__hi0_theme=dark&channel=live HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${hubPort}\r\n` +
            'Origin: null\r\n' +
            'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      let buf = '';
      let sentPayload = false;
      sock.on('data', (c) => {
        buf += c.toString('latin1');
        if (!sentPayload && buf.includes('\r\n\r\n')) {
          assert.match(buf, /^HTTP\/1\.1 101 Switching Protocols/);
          sentPayload = true;
          sock.write('STUDIO_MSG');
        } else if (buf.includes('HUB_ECHO:STUDIO_MSG')) {
          sock.destroy();
          resolveEcho(buf);
        }
      });
      sock.once('error', rejectWs);
    });
    assert.match(hubEcho, /HUB_ECHO:STUDIO_MSG/);
    assert.equal(lastUpstreamWsUrl, '/ws?channel=live');
  } finally {
    await hub.close();
    backend.closeAllConnections?.();
    await new Promise<void>((r) => backend.close(() => r()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Portless *.hi0.localhost proxy sets CORS for Origin: null sandboxed iframes, and Studio Kit/SDK guard against mount & port-hijack bugs', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-portless-cors-'));
  const backend = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, items: 3 }));
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = (backend.address() as net.AddressInfo).port;

  const devPortProxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => 0,
    openTunnel: async (guestPort: number) =>
      new Promise((resolveTunnel, rejectTunnel) => {
        const socket = net.createConnection({ host: '127.0.0.1', port: guestPort });
        socket.once('connect', () => resolveTunnel({ socket, initialData: Buffer.alloc(0) }));
        socket.once('error', rejectTunnel);
      }),
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: wsDir,
    devPortProxy,
    initialControlState: 'AGENT_CONTROL',
  });
  const hubPort = Number(new URL(hub.url).port);

  try {
    await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'cors-agent', displayName: 'CORS Agent' }),
    });
    const initRes = await fetch(`${hub.url}/mcp?user=cors-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
        },
      }),
    });
    const sid = initRes.headers.get('mcp-session-id')!;

    const presRes = await fetch(`${hub.url}/mcp?user=cors-agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'hi0_present',
          arguments: { title: 'Daily Digest', app: { port: backendPort, path: '/' } },
        },
      }),
    });
    const presBody = (await presRes.json()) as {
      result: { structuredContent?: { openUrl?: string } };
    };
    const openUrl = presBody.result.structuredContent?.openUrl ?? '';
    const slugHost = new URL(openUrl).host;
    assert.ok(slugHost.includes('.hi0.localhost'));

    const rawResp = await new Promise<string>((resolveHttp, rejectHttp) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path: '/api/items',
          method: 'GET',
          headers: {
            Host: slugHost,
            Origin: 'null',
          },
        },
        (res) => {
          let body = '';
          res.on('data', (c) => {
            body += c.toString('utf8');
          });
          res.on('end', () => {
            resolveHttp(`${res.statusCode}|${res.headers['access-control-allow-origin'] ?? ''}|${body}`);
          });
        },
      );
      req.on('error', rejectHttp);
      req.end();
    });
    assert.match(rawResp, /^200\|\*\|/);
    assert.match(rawResp, /"items":3/);

    assert.ok(HI0_STUDIO_KIT_JS.includes("typeof rootOrSelector.appendChild !== 'function'"));
    assert.ok(HI0_STUDIO_KIT_JS.includes("typeof act.onClick === 'function'"));
    assert.ok(HI0_PYTHON_STUDIO_SDK_SOURCE.includes('/proc/net/tcp'));
    assert.ok(HI0_PYTHON_STUDIO_SDK_SOURCE.includes('run_env["PORT"] = str(port_i)'));
    assert.ok(HI0_PYTHON_STUDIO_SDK_SOURCE.includes('proc.poll() is None'));
  } finally {
    await hub.close();
    backend.closeAllConnections?.();
    await new Promise<void>((r) => backend.close(() => r()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});
