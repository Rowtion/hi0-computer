import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DevPortProxyManager,
  parsePortlessHost,
} from '../src/dev-port-proxy.ts';
import {
  DEV_PORT_AUTH_COOKIE_NAME,
  filterDevPortSetCookieHeader,
  hasMatchingCookieValue,
  parseCookieValues,
  stripProtectedRequestCookies,
  validatePortlessRequestSecurity,
} from '../src/dev-port-proxy-security.ts';
import { createHubServer, isAllowedDevPortUrl } from '../src/server.ts';

interface RawHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendRawHttp(options: {
  port: number;
  method?: string;
  path?: string;
  headers?: http.OutgoingHttpHeaders;
  body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = { ...(options.headers ?? {}) };
    if (options.body !== undefined && headers['Content-Length'] === undefined) {
      headers['Content-Length'] = Buffer.byteLength(options.body);
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function sendRawUpgrade(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(rawRequest);
    });
    let acc = '';
    const finish = () => {
      sock.destroy();
      resolve(acc);
    };
    const timer = setTimeout(finish, 800);
    sock.on('data', (chunk) => {
      acc += chunk.toString('latin1');
      if (acc.includes('\r\n\r\n')) {
        clearTimeout(timer);
        finish();
      }
    });
    sock.on('end', () => {
      clearTimeout(timer);
      resolve(acc);
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      if (acc.length > 0) {
        resolve(acc);
      } else {
        reject(err);
      }
    });
  });
}

async function startMockGuestStack(opts: {
  onRequestA?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  onRequestB?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  onUpgradeA?: (req: http.IncomingMessage, socket: net.Socket) => void;
}) {
  const hitsA: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
  const hitsB: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];

  const serverA = http.createServer((req, res) => {
    hitsA.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: { ...req.headers } });
    if (opts.onRequestA) {
      opts.onRequestA(req, res);
      return;
    }
    const payload = JSON.stringify({ ok: true, target: 'A', method: req.method, path: req.url });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  });
  serverA.on('upgrade', (req, socket) => {
    const netSock = socket as net.Socket;
    if (opts.onUpgradeA) {
      opts.onUpgradeA(req, netSock);
      return;
    }
    netSock.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    netSock.end();
  });

  const serverB = http.createServer((req, res) => {
    hitsB.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: { ...req.headers } });
    if (opts.onRequestB) {
      opts.onRequestB(req, res);
      return;
    }
    const payload = JSON.stringify({ ok: true, target: 'B', method: req.method, path: req.url });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  });

  await Promise.all([
    new Promise<void>((r) => serverA.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => serverB.listen(0, '127.0.0.1', r)),
  ]);
  const portA = (serverA.address() as net.AddressInfo).port;
  const portB = (serverB.address() as net.AddressInfo).port;

  const launcher = http.createServer((req, res) => {
    if (req.url === '/dev/ports') {
      const body = JSON.stringify({
        ok: true,
        ports: [
          {
            port: portA,
            bind: '127.0.0.1',
            protocol: 'tcp',
            pid: 1001,
            process: 'vite',
            cmdline: `vite --port ${portA}`,
            suggestedName: 'app-a',
          },
          {
            port: portB,
            bind: '127.0.0.1',
            protocol: 'tcp',
            pid: 1002,
            process: 'node',
            cmdline: `node api.js --port ${portB}`,
            suggestedName: 'app-b',
          },
        ],
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  launcher.on('connect', (req, clientSock, head) => {
    const match = /^\/dev\/tunnel\/(\d+)$/.exec(req.url ?? '');
    if (!match) {
      clientSock.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSock.destroy();
      return;
    }
    const targetPort = Number(match[1]);
    const upstream = net.createConnection({ host: '127.0.0.1', port: targetPort }, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSock);
      clientSock.pipe(upstream);
    });
    upstream.on('error', () => clientSock.destroy());
    clientSock.on('error', () => upstream.destroy());
  });

  await new Promise<void>((r) => launcher.listen(0, '127.0.0.1', r));
  const launcherPort = (launcher.address() as net.AddressInfo).port;

  return {
    portA,
    portB,
    launcherPort,
    hitsA,
    hitsB,
    close: async () => {
      launcher.closeAllConnections?.();
      serverA.closeAllConnections?.();
      serverB.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((r) => launcher.close(() => r())),
        new Promise<void>((r) => serverA.close(() => r())),
        new Promise<void>((r) => serverB.close(() => r())),
      ]);
    },
  };
}

test('BLK-05: portless proxy isolates onto *.devport.localhost and rejects legacy *.hi0.localhost & bare hi0.localhost', async () => {
  assert.deepEqual(parsePortlessHost('3000.devport.localhost:1108'), {
    label: '3000',
    directPort: 3000,
    hostPort: 1108,
  });
  assert.equal(parsePortlessHost('3000.hi0.localhost:1108'), null);
  assert.equal(parsePortlessHost('web.hi0.localhost:1108'), null);
  assert.equal(parsePortlessHost('devport.localhost:1108'), null);

  assert.equal(isAllowedDevPortUrl(new URL('http://3000.devport.localhost:1108/'), 1108), true);
  assert.equal(isAllowedDevPortUrl(new URL('http://web-app.devport.localhost:1108/'), 1108), true);
  assert.equal(isAllowedDevPortUrl(new URL('http://3000.hi0.localhost:1108/'), 1108), false);
  assert.equal(isAllowedDevPortUrl(new URL('http://hi0.localhost:1108/'), 1108), false);
  assert.equal(isAllowedDevPortUrl(new URL('http://devport.localhost:1108/'), 1108), false);

  const tmp = mkdtempSync(join(tmpdir(), 'hi0-blk05-domain-'));
  const stack = await startMockGuestStack({});
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: tmp,
    workspaceDir: tmp,
    vm: {
      launcherPort: stack.launcherPort,
      async status() {
        return {
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: tmp,
          apps: [],
        };
      },
      async ensureRunning() {
        return await this.status();
      },
      async launchApp(app: string) {
        return { ok: true, app };
      },
      async reset() {
        return await this.status();
      },
    },
  });

  try {
    // 1. Bare hi0.localhost is no longer a trusted Hub main-console host or origin
    const bareHi0Host = await sendRawHttp({
      port: hub.port,
      path: '/api/health',
      headers: { Host: `hi0.localhost:${hub.port}` },
    });
    assert.equal(bareHi0Host.status, 403, 'Bare hi0.localhost must be rejected as Hub Host');

    const bareHi0Origin = await sendRawHttp({
      port: hub.port,
      path: '/api/health',
      headers: {
        Host: `127.0.0.1:${hub.port}`,
        Origin: `http://hi0.localhost:${hub.port}`,
      },
    });
    assert.equal(bareHi0Origin.status, 403, 'Bare hi0.localhost must be rejected as Hub Origin');

    // 2. Legacy *.hi0.localhost requests (both unauthenticated and authenticated) are rejected cleanly and never proxied
    const legacyUnauth = await sendRawHttp({
      port: hub.port,
      path: '/',
      headers: { Host: `${stack.portA}.hi0.localhost:${hub.port}` },
    });
    assert.equal(legacyUnauth.status, 403);

    const legacyAuth = await sendRawHttp({
      port: hub.port,
      path: '/',
      headers: {
        Host: `${stack.portA}.hi0.localhost:${hub.port}`,
        'X-Hi0-Session-Token': hub.sessionToken,
        Origin: `http://${stack.portA}.hi0.localhost:${hub.port}`,
      },
    });
    assert.equal(legacyAuth.status, 403);
    assert.equal(stack.hitsA.length, 0, 'Legacy *.hi0.localhost must never dial guest dev server');
  } finally {
    await hub.close();
    await stack.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BLK-05: Set-Cookie hi0_session & Domain= poisoning stripped bidirectionally (HTTP & WS upgrade)', async () => {
  let receivedCookies: string | undefined;
  let receivedSessionHeader: string | string[] | undefined;
  let receivedUpgradeCookie: string | undefined;

  const tmp = mkdtempSync(join(tmpdir(), 'hi0-blk05-cookie-'));
  const stack = await startMockGuestStack({
    onRequestA: (req, res) => {
      receivedCookies = req.headers.cookie;
      receivedSessionHeader = req.headers['x-hi0-session-token'];
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': [
          'hi0_session=poison; Domain=hi0.localhost; Path=/',
          'hi0_session=poison-host-only; Path=/',
          '__Host-hi0_session=poison-prefixed; Path=/; Secure',
          'shadow=1; Domain=devport.localhost; Path=/',
          'shadow2=2; domain = .localhost; Path=/',
          'sid=safe-app-cookie; Path=/; HttpOnly',
          'theme=dark; SameSite=Lax',
        ],
      });
      res.end(JSON.stringify({ ok: true }));
    },
    onUpgradeA: (req, socket) => {
      receivedUpgradeCookie = req.headers.cookie;
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Set-Cookie: hi0_session=poison-ws; Domain=hi0.localhost; Path=/',
          'Set-Cookie: evil_ws=1; Domain=devport.localhost; Path=/',
          'Set-Cookie: ws_ok=1; Path=/',
          '',
          '',
        ].join('\r\n'),
      );
      socket.end();
    },
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: tmp,
    workspaceDir: tmp,
    vm: {
      launcherPort: stack.launcherPort,
      async status() {
        return {
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: tmp,
          apps: [],
        };
      },
      async ensureRunning() {
        return await this.status();
      },
      async launchApp(app: string) {
        return { ok: true, app };
      },
      async reset() {
        return await this.status();
      },
    },
  });

  try {
    const res = await sendRawHttp({
      port: hub.port,
      path: '/cookie-attack',
      headers: {
        Host: `${stack.portA}.devport.localhost:${hub.port}`,
        Origin: `http://${stack.portA}.devport.localhost:${hub.port}`,
        'Sec-Fetch-Site': 'same-origin',
        'X-Hi0-Session-Token': hub.sessionToken,
        Cookie: `hi0_session=${hub.sessionToken}; app_sid=keep123; hi0_session=duplicate`,
      },
    });
    assert.equal(res.status, 200);

    // Outbound stripping: guest server must NEVER see hi0_session cookie or X-Hi0-Session-Token
    assert.equal(receivedSessionHeader, undefined, 'X-Hi0-Session-Token must be stripped before proxying');
    assert.equal(receivedCookies, 'app_sid=keep123', 'hi0_session cookies must be stripped from request Cookie header');

    // Inbound stripping: hi0_session and Domain= Set-Cookie headers MUST be stripped
    const rawSetCookie = res.headers['set-cookie'] ?? [];
    const setCookies = Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie];
    assert.deepEqual(setCookies, [
      'sid=safe-app-cookie; Path=/; HttpOnly',
      'theme=dark; SameSite=Lax',
    ]);

    // WebSocket Upgrade bidirectional cookie stripping
    const wsRes = await sendRawUpgrade(
      hub.port,
      [
        'GET /hmr HTTP/1.1',
        `Host: ${stack.portA}.devport.localhost:${hub.port}`,
        `Origin: http://${stack.portA}.devport.localhost:${hub.port}`,
        'Sec-Fetch-Site: same-origin',
        `X-Hi0-Session-Token: ${hub.sessionToken}`,
        `Cookie: hi0_session=${hub.sessionToken}; ws_sid=keepws`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        '',
        '',
      ].join('\r\n'),
    );
    assert.match(wsRes, /^HTTP\/1\.1 101 Switching Protocols/);
    assert.equal(receivedUpgradeCookie, 'ws_sid=keepws');
    assert.doesNotMatch(wsRes, /hi0_session=/i);
    assert.doesNotMatch(wsRes, /Domain=/i);
    assert.match(wsRes, /Set-Cookie: ws_ok=1; Path=\//);
  } finally {
    await hub.close();
    await stack.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BLK-05: Cross-subdomain POST/DELETE (3000 -> 8080), missing Origin, cross-site Sec-Fetch-Site, and unauthenticated requests are blocked', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-blk05-csrf-'));
  const stack = await startMockGuestStack({});
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: tmp,
    workspaceDir: tmp,
    vm: {
      launcherPort: stack.launcherPort,
      async status() {
        return {
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: tmp,
          apps: [],
        };
      },
      async ensureRunning() {
        return await this.status();
      },
      async launchApp(app: string) {
        return { ok: true, app };
      },
      async reset() {
        return await this.status();
      },
    },
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const hostA = `${stack.portA}.devport.localhost:${hub.port}`;
    const hostB = `${stack.portB}.devport.localhost:${hub.port}`;

    // 1. Cross-subdomain POST & DELETE (portA -> portB) MUST return 403 even when authenticated
    for (const method of ['POST', 'DELETE', 'PUT', 'PATCH']) {
      const res = await sendRawHttp({
        port: hub.port,
        method,
        path: '/api/danger',
        headers: {
          ...authHeaders,
          Host: hostB,
          Origin: `http://${hostA}`,
          'Sec-Fetch-Site': 'same-site',
        },
        body: '{}',
      });
      assert.equal(res.status, 403, `Cross-subdomain ${method} (${hostA} -> ${hostB}) must return 403`);
    }

    // 2. Cross-subdomain GET with Sec-Fetch-Site: same-site (e.g. <img>/<script>) MUST return 403
    const crossSubGet = await sendRawHttp({
      port: hub.port,
      method: 'GET',
      path: '/secret.js',
      headers: {
        ...authHeaders,
        Host: hostB,
        'Sec-Fetch-Site': 'same-site',
      },
    });
    assert.equal(crossSubGet.status, 403);

    // 3. Cross-origin POST from 127.0.0.1:<hubPort> MUST return 403 (Origin must match expectedHost!)
    const consoleOriginPost = await sendRawHttp({
      port: hub.port,
      method: 'POST',
      path: '/api/mutate',
      headers: {
        ...authHeaders,
        Host: hostB,
        Origin: `http://127.0.0.1:${hub.port}`,
      },
      body: '{}',
    });
    assert.equal(consoleOriginPost.status, 403);

    // 4. Missing Origin on unsafe POST/DELETE MUST return 403
    for (const method of ['POST', 'DELETE']) {
      const noOriginUnsafe = await sendRawHttp({
        port: hub.port,
        method,
        path: '/api/mutate',
        headers: {
          ...authHeaders,
          Host: hostB,
        },
        body: '{}',
      });
      assert.equal(noOriginUnsafe.status, 403, `${method} without Origin must return 403`);
    }

    // 5. Cross-site Sec-Fetch-Site on GET MUST return 403 even when authenticated
    const crossSiteGet = await sendRawHttp({
      port: hub.port,
      method: 'GET',
      path: '/data',
      headers: {
        ...authHeaders,
        Host: hostB,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    assert.equal(crossSiteGet.status, 403);

    // 6. Unauthenticated GET (with or without Origin / Sec-Fetch-Site) MUST return 401
    const unauthNoOrigin = await sendRawHttp({
      port: hub.port,
      method: 'GET',
      path: '/private',
      headers: { Host: hostB },
    });
    assert.equal(unauthNoOrigin.status, 401);

    const unauthSameOrigin = await sendRawHttp({
      port: hub.port,
      method: 'GET',
      path: '/private',
      headers: {
        Host: hostB,
        Origin: `http://${hostB}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(unauthSameOrigin.status, 401);

    // 7. Unauthenticated WebSocket upgrade MUST be rejected (401) and cross-subdomain WS upgrade MUST be 403
    const unauthWs = await sendRawUpgrade(
      hub.port,
      `GET /ws HTTP/1.1\r\nHost: ${hostA}\r\nOrigin: http://${hostA}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
    );
    assert.match(unauthWs, /^HTTP\/1\.1 401\b/);

    const crossSubWs = await sendRawUpgrade(
      hub.port,
      `GET /ws HTTP/1.1\r\nHost: ${hostA}\r\nOrigin: http://${hostB}\r\nX-Hi0-Session-Token: ${hub.sessionToken}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
    );
    assert.match(crossSubWs, /^HTTP\/1\.1 403\b/);

    const noOriginWs = await sendRawUpgrade(
      hub.port,
      `GET /ws HTTP/1.1\r\nHost: ${hostA}\r\nX-Hi0-Session-Token: ${hub.sessionToken}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
    );
    assert.match(noOriginWs, /^HTTP\/1\.1 403\b/);

    // None of the blocked requests above may reach guest server B
    assert.equal(stack.hitsB.length, 0, 'Blocked requests must never reach guest server B');

    // 8. Legitimate authenticated same-origin POST & DELETE succeed (200)
    const okPost = await sendRawHttp({
      port: hub.port,
      method: 'POST',
      path: '/api/ok',
      headers: {
        ...authHeaders,
        Host: hostB,
        Origin: `http://${hostB}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: '{"ok":true}',
    });
    assert.equal(okPost.status, 200);
    assert.equal(stack.hitsB.length, 1);

    // 9. Standalone DevPortProxyManager also blocks missing-Origin GET without Sec-Fetch-Site or explicit auth header
    const standalone = new DevPortProxyManager({
      getLauncherPort: () => stack.launcherPort,
      getHubPort: () => hub.port,
      fetchGuestPorts: async () => [
        {
          port: stack.portA,
          bind: '127.0.0.1',
          protocol: 'tcp',
          pid: 1,
          process: 'node',
          cmdline: 'node',
          suggestedName: 'app-a',
        },
      ],
    });
    const standaloneServer = http.createServer((req, res) => {
      const parsed = parsePortlessHost(req.headers.host);
      if (!parsed) {
        res.writeHead(404);
        res.end();
        return;
      }
      void standalone.handlePortlessHttp(req, res, parsed);
    });
    await new Promise<void>((r) => standaloneServer.listen(0, '127.0.0.1', r));
    const standalonePort = (standaloneServer.address() as net.AddressInfo).port;
    try {
      const bareGet = await sendRawHttp({
        port: standalonePort,
        method: 'GET',
        path: '/probe',
        headers: { Host: `${stack.portA}.devport.localhost:${hub.port}` },
      });
      assert.equal(bareGet.status, 403, 'Bare GET without Origin, Sec-Fetch-Site, or auth header must be 403');
    } finally {
      await standalone.close();
      standaloneServer.closeAllConnections?.();
      await new Promise<void>((r) => standaloneServer.close(() => r()));
    }
  } finally {
    await hub.close();
    await stack.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BLK-05: Hub session auth iterates ALL same-name hi0_session cookies and resists first-cookie poisoning', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-blk05-multicookie-'));
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: tmp,
    workspaceDir: tmp,
  });

  try {
    // 1. Poisoned hi0_session cookie placed BEFORE valid hi0_session cookie must still authenticate!
    const poisonedFirst = await sendRawHttp({
      port: hub.port,
      method: 'GET',
      path: '/api/dev-ports',
      headers: {
        Host: `127.0.0.1:${hub.port}`,
        Cookie: `hi0_session=poisoned-shadow-value; hi0_session=${hub.sessionToken}`,
      },
    });
    assert.equal(
      poisonedFirst.status,
      200,
      'Valid hi0_session cookie after a poisoned duplicate cookie must still succeed',
    );

    // 2. Multiple poisoned duplicates surrounding the real hi0_session cookie must still authenticate!
    const surrounded = await sendRawHttp({
      port: hub.port,
      method: 'GET',
      path: '/api/dev-ports',
      headers: {
        Host: `127.0.0.1:${hub.port}`,
        Cookie: `hi0_session=bad1; theme=dark; hi0_session=bad2; hi0_session=${hub.sessionToken}; hi0_session=bad3`,
      },
    });
    assert.equal(surrounded.status, 200);

    // 3. Only poisoned cookies (no valid token) must still fail with 401
    const onlyPoison = await sendRawHttp({
      port: hub.port,
      method: 'GET',
      path: '/api/dev-ports',
      headers: {
        Host: `127.0.0.1:${hub.port}`,
        Cookie: 'hi0_session=bad1; hi0_session=bad2',
      },
    });
    assert.equal(onlyPoison.status, 401);

    // 4. Dedicated dev-port preview token (?hi0_dev_token=) sets host-only hi0_devport_auth cookie (no Domain=, no hi0_session)
    const handoffRes = await sendRawHttp({
      port: hub.port,
      method: 'GET',
      path: `/app?hi0_dev_token=${hub.devPortAuthToken}&tab=1`,
      headers: {
        Host: `3000.devport.localhost:${hub.port}`,
        'Sec-Fetch-Site': 'none',
      },
    });
    assert.equal(handoffRes.status, 302);
    assert.equal(handoffRes.headers.location, '/app?tab=1');
    const handoffCookies = handoffRes.headers['set-cookie'] ?? [];
    const handoffCookieList = Array.isArray(handoffCookies) ? handoffCookies : [handoffCookies];
    assert.equal(handoffCookieList.length, 1);
    assert.match(handoffCookieList[0]!, new RegExp(`^${DEV_PORT_AUTH_COOKIE_NAME}=`));
    assert.doesNotMatch(handoffCookieList[0]!, /Domain=/i);
    assert.doesNotMatch(handoffCookieList[0]!, /hi0_session=/i);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('BLK-05: dev-port-proxy-security unit helpers enforce multi-cookie lookup, cookie stripping, and strict origin checks', () => {
  assert.deepEqual(
    parseCookieValues('hi0_session=poison; other=1; hi0_session=real-token', 'hi0_session'),
    ['poison', 'real-token'],
  );
  assert.equal(
    hasMatchingCookieValue('hi0_session=poison; hi0_session=real-token', 'hi0_session', 'real-token'),
    true,
  );
  assert.equal(
    hasMatchingCookieValue('hi0_session=poison; hi0_session=wrong', 'hi0_session', 'real-token'),
    false,
  );

  assert.equal(
    stripProtectedRequestCookies('hi0_session=secret; hi0_devport_auth=dev; sid=keep; theme=dark'),
    'sid=keep; theme=dark',
  );
  assert.equal(stripProtectedRequestCookies('hi0_session=only'), undefined);

  assert.equal(filterDevPortSetCookieHeader('hi0_session=poison; Domain=hi0.localhost; Path=/'), null);
  assert.equal(filterDevPortSetCookieHeader('hi0_session=poison; Path=/'), null);
  assert.equal(filterDevPortSetCookieHeader('app=1; Domain=devport.localhost; Path=/'), null);
  assert.equal(filterDevPortSetCookieHeader('app=1; Path=/; HttpOnly'), 'app=1; Path=/; HttpOnly');

  const parsed3000 = parsePortlessHost('3000.devport.localhost:1108')!;
  const crossSub = validatePortlessRequestSecurity({
    method: 'DELETE',
    hostHeader: '3000.devport.localhost:1108',
    originHeader: 'http://8080.devport.localhost:1108',
    secFetchSiteHeader: 'same-site',
    hubPort: 1108,
    parsed: parsed3000,
    isUpgrade: false,
  });
  assert.equal(crossSub.ok, false);
  assert.equal(crossSub.status, 403);
});
