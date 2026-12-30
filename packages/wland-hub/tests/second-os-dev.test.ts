import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { ArtifactBackendSupervisor } from '../src/artifacts/artifact-backend-supervisor.ts';
import {
  DevPortProxyManager,
  isValidDevPort,
  parsePortlessHost,
} from '../src/dev-port-proxy.ts';
import { InputArbiter } from '../src/index.ts';
import { createMcpRuntime } from '../src/mcp-runtime.ts';
import { createHubServer } from '../src/server.ts';
import { ShadowCompositor } from '../src/shadow-compositor.ts';
import { resolveAllowedShellCwd } from '../src/vm-driver.ts';

test('parsePortlessHost and isValidDevPort validate portless subdomains and reserved ports', () => {
  assert.deepEqual(parsePortlessHost('5173.devport.localhost:1108'), {
    label: '5173',
    directPort: 5173,
    hostPort: 1108,
  });
  assert.deepEqual(parsePortlessHost('my-app.devport.localhost'), {
    label: 'my-app',
    directPort: null,
    hostPort: null,
  });
  assert.deepEqual(parsePortlessHost('48080.devport.localhost:1108'), {
    label: '48080',
    directPort: null,
    hostPort: 1108,
  });
  assert.deepEqual(parsePortlessHost('48082.devport.localhost:18789'), {
    label: '48082',
    directPort: null,
    hostPort: 18789,
  });
  assert.equal(parsePortlessHost('5173.devport.localhost:abc'), null);
  assert.equal(parsePortlessHost('5173.devport.localhost:99999'), null);
  assert.equal(parsePortlessHost('5173.hi0.localhost:1108'), null);
  assert.equal(parsePortlessHost('127.0.0.1:1108'), null);
  assert.equal(parsePortlessHost('localhost:1108'), null);
  assert.equal(parsePortlessHost('a.b.devport.localhost'), null);
  assert.equal(isValidDevPort(5173), true);
  assert.equal(isValidDevPort(48080), false);
  assert.equal(isValidDevPort(48081), false);
  assert.equal(isValidDevPort(48082), false);
  assert.equal(isValidDevPort(9222), false);
  assert.equal(isValidDevPort(49282, [49282]), false);
  const prevAudioPort = process.env.HI0_AUDIO_PORT;
  try {
    process.env.HI0_AUDIO_PORT = '49382';
    assert.equal(isValidDevPort(49382), false);
    assert.deepEqual(parsePortlessHost('49382.devport.localhost:18789'), {
      label: '49382',
      directPort: null,
      hostPort: 18789,
    });
  } finally {
    if (prevAudioPort === undefined) {
      delete process.env.HI0_AUDIO_PORT;
    } else {
      process.env.HI0_AUDIO_PORT = prevAudioPort;
    }
  }
});

test('Portless HTTP proxy, alias routing, and host local TCP forward work end-to-end through Hub', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-portless-e2e-'));

  // 1. Real target dev server simulating Vite/Next inside container
  const devServer = http.createServer((req, res) => {
    const payload = JSON.stringify({
      ok: true,
      path: req.url,
      seenHost: req.headers.host,
      forwardedHost: req.headers['x-forwarded-host'] ?? null,
    });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  });
  await new Promise<void>((r) => devServer.listen(0, '127.0.0.1', r));
  const devPort = (devServer.address() as net.AddressInfo).port;

  // 2. Simulated guest_launcher serving GET /dev/ports and CONNECT /dev/tunnel/<port>
  const fakeLauncher = http.createServer((req, res) => {
    if (req.url === '/dev/ports') {
      const body = JSON.stringify({
        ok: true,
        ports: [
          {
            port: devPort,
            bind: '127.0.0.1',
            protocol: 'tcp',
            pid: 999,
            process: 'vite',
            cmdline: 'node vite --port ' + devPort,
            suggestedName: 'frontend',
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
  fakeLauncher.on('connect', (req, clientSock, head) => {
    const m = /^\/dev\/tunnel\/(\d+)$/.exec(req.url ?? '');
    if (!m) {
      clientSock.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSock.destroy();
      return;
    }
    const targetPort = Number(m[1]);
    const upstream = net.createConnection({ host: '127.0.0.1', port: targetPort }, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSock);
      clientSock.pipe(upstream);
    });
    upstream.on('error', () => clientSock.destroy());
    clientSock.on('error', () => upstream.destroy());
  });
  await new Promise<void>((r) => fakeLauncher.listen(0, '127.0.0.1', r));
  const launcherPort = (fakeLauncher.address() as net.AddressInfo).port;

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: tmp,
    workspaceDir: tmp,
    vm: {
      launcherPort,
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
    // List discovered dev ports via Hub API
    const listRes = await fetch(`${hub.url}/api/dev-ports`, { headers: authHeaders });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      ports: Array<{ port: number; alias: string; portlessUrl: string; portUrl: string }>;
    };
    assert.equal(listJson.ok, true);
    assert.equal(listJson.ports.length, 1);
    assert.equal(listJson.ports[0].alias, 'frontend');
    assert.equal(listJson.ports[0].portlessUrl, `http://frontend.devport.localhost:${hub.port}`);

    // Register custom alias "web" -> devPort
    const aliasRes = await fetch(`${hub.url}/api/dev-ports/alias`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ name: 'web', port: devPort }),
    });
    assert.equal(aliasRes.status, 200);

    // Hit Hub with authenticated Portless Host header `web.devport.localhost:<hubPort>` via raw http.request
    const portlessBody = await new Promise<string>((resolveBody, rejectBody) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hub.port,
          path: '/hello?x=1',
          method: 'GET',
          headers: {
            Host: `web.devport.localhost:${hub.port}`,
            ...authHeaders,
          },
        },
        (res) => {
          let chunks = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (chunks += c));
          res.on('end', () => resolveBody(chunks));
        },
      );
      req.on('error', rejectBody);
      req.end();
    });
    const parsedPortless = JSON.parse(portlessBody) as {
      ok: boolean;
      path: string;
      seenHost: string;
      forwardedHost: string;
    };
    assert.equal(parsedPortless.ok, true);
    assert.equal(parsedPortless.path, '/hello?x=1');
    assert.equal(parsedPortless.seenHost, `localhost:${devPort}`);
    assert.equal(parsedPortless.forwardedHost, `web.devport.localhost:${hub.port}`);

    // Retired /api/dev-ports/forward returns 404 while Portless Host-header routing stays live
    const retiredFwdRes = await fetch(`${hub.url}/api/dev-ports/forward`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ guestPort: devPort, hostPort: 0 }),
    });
    assert.equal(retiredFwdRes.status, 404);

    // Ensure standalone DevPortProxyManager also enforces alias validation
    const standalone = new DevPortProxyManager({
      getLauncherPort: () => null,
      getHubPort: () => 1108,
    });
    assert.equal(standalone.setAlias('1234', 3000).ok, false);
    assert.equal(standalone.setAlias('bad_name', 3000).ok, false);
    assert.equal(standalone.setAlias('api', 48080).ok, false);
    assert.equal(standalone.setAlias('api', 3000).ok, true);
    await standalone.close();
  } finally {
    await hub.close();
    await new Promise<void>((r) => fakeLauncher.close(() => r()));
    await new Promise<void>((r) => devServer.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveAllowedShellCwd allows /workspace and /projects/<mountName> while blocking escapes', () => {
  assert.equal(resolveAllowedShellCwd(undefined), '/workspace');
  assert.equal(resolveAllowedShellCwd('/workspace/app'), '/workspace/app');
  assert.equal(resolveAllowedShellCwd('sub/dir'), '/workspace/sub/dir');
  assert.equal(resolveAllowedShellCwd('/projects'), '/projects');
  assert.equal(resolveAllowedShellCwd('/projects/my-repo'), '/projects/my-repo');
  assert.equal(resolveAllowedShellCwd('/projects/my-repo/packages/web'), '/projects/my-repo/packages/web');

  for (const bad of ['/etc', '/tmp', '/workspace/../etc', '/projects/../etc', '/projects/bad name']) {
    assert.throws(() => resolveAllowedShellCwd(bad), /Working directory must stay inside/);
  }
});

test('MCP runtime surfaces portless devPorts in app_list and background shell status', async () => {
  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-test',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: '/workspace',
        apps: [],
      }),
      ensureRunning: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-test',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: '/workspace',
        apps: [],
      }),
      reset: async () => ({
        runtime: 'apple-container',
        vmName: 'test-vm',
        image: 'hi0-test',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: '/workspace',
        apps: [],
      }),
      launchApp: async () => ({ ok: true }),
      execShell: async () => ({
        exitCode: 0,
        stdout: 'listening on 5173',
        stderr: '',
        cwd: '/projects/my-web',
        user: 'guiuser' as const,
      }),
    },
    listDevPorts: async () => [
      {
        port: 5173,
        process: 'node',
        suggestedName: 'my-web',
        alias: 'web',
        url: 'http://web.hi0.localhost:1108',
        hostForwardPort: 5173,
      },
    ],
  });

  const listRes = await runtime.executeTool('app_list', {});
  assert.equal(listRes.ok, true);
  const listData = listRes.data as {
    devPorts?: Array<{ port: number; name: string; url: string; hostForwardUrl?: string }>;
  };
  assert.deepEqual(listData.devPorts, [
    {
      port: 5173,
      process: 'node',
      name: 'web',
      url: 'http://web.hi0.localhost:1108',
      hostForwardUrl: 'http://127.0.0.1:5173',
    },
  ]);

  const bgRes = await runtime.executeTool('shell_exec', {
    command: 'pnpm dev',
    cwd: '/projects/my-web',
    background: true,
  });
  assert.equal(bgRes.ok, true);
  const jobId = (bgRes.data as { jobId: string }).jobId;
  const stRes = await runtime.executeTool('shell_exec', { jobAction: 'status', jobId });
  assert.equal(stRes.ok, true);
  const stData = stRes.data as { devPorts?: Array<{ port: number; name: string; url: string }> };
  assert.deepEqual(stData.devPorts, [
    { port: 5173, name: 'web', url: 'http://web.hi0.localhost:1108' },
  ]);
});

test('ShadowCompositor auto-disconnects after idleDisconnectMs when idle and skips while busy', async () => {
  let busy = true;
  let disposed = 0;
  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    idleDisconnectMs: 90,
    isBusy: () => busy,
  });

  try {
    // Inject minimal fake headless instance to test idle disconnect timer cleanly without wlandr
    const internals = shadow as unknown as {
      headless: { dispose: () => void } | null;
      synced: boolean;
    };
    internals.headless = {
      dispose: () => {
        disposed += 1;
      },
    };
    internals.synced = true;
    shadow.touchActivity();

    // While busy, idle timer must keep connection alive
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(shadow.isConnected(), true);
    assert.equal(disposed, 0);

    // Once idle, connection automatically drops after idleDisconnectMs
    busy = false;
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(shadow.isConnected(), false);
    assert.equal(disposed, 1);
  } finally {
    shadow.disconnect();
  }
});

test('DevPortProxyManager pins Origin port to hubPort, restricts hostForward ports, cleans up early-aborted/404 requests, preserves multi Set-Cookie, and proxies WS upgrades', async () => {
  const devServer = http.createServer((req, res) => {
    if (req.url === '/cookies') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': ['sid=alpha; Path=/', 'theme=dark; SameSite=Lax'],
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  devServer.on('upgrade', (_req, socket) => {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    socket.on('data', (chunk) => socket.write(Buffer.concat([Buffer.from('WS_UP:'), chunk])));
    socket.on('end', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.resume();
  });
  await new Promise<void>((r) => devServer.listen(0, '127.0.0.1', r));
  const devPort = (devServer.address() as net.AddressInfo).port;

  let hubPort = 0;
  let openedUpstreamSockets: net.Socket[] = [];
  let delayOpenTunnelMs = 0;

  const proxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => hubPort,
    fetchGuestPorts: async () => [
      {
        port: devPort,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 101,
        process: 'vite',
        cmdline: 'vite',
        suggestedName: 'web',
      },
    ],
    openTunnel: async (guestPort) => {
      if (delayOpenTunnelMs > 0) {
        await new Promise((r) => setTimeout(r, delayOpenTunnelMs));
      }
      const socket = await new Promise<net.Socket>((resConn, rejConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port: guestPort }, () => resConn(s));
        s.once('error', rejConn);
      });
      openedUpstreamSockets.push(socket);
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  const hostServer = http.createServer((req, res) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      res.writeHead(404);
      res.end();
      return;
    }
    void proxy.handlePortlessHttp(req, res, parsed);
  });
  hostServer.on('upgrade', (req, socket, head) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      socket.destroy();
      return;
    }
    void proxy.handlePortlessUpgrade(req, socket, head, parsed);
  });
  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  hubPort = (hostServer.address() as net.AddressInfo).port;

  try {
    // 1. Cross-port localhost Origin (`http://localhost:3000`) MUST be rejected with 403, while exact devport Origin succeeds
    const crossPortStatus = await new Promise<number>((resolveStatus, rejectReq) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path: '/cookies',
          method: 'GET',
          headers: {
            Host: `web.devport.localhost:${hubPort}`,
            Origin: 'http://localhost:3000',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on('error', rejectReq);
      req.end();
    });
    assert.equal(crossPortStatus, 403);

    const samePortStatus = await new Promise<number>((resolveStatus, rejectReq) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path: '/cookies',
          method: 'GET',
          headers: {
            Host: `web.devport.localhost:${hubPort}`,
            Origin: `http://web.devport.localhost:${hubPort}`,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on('error', rejectReq);
      req.end();
    });
    assert.equal(samePortStatus, 200);

    // 2. startHostForward rejects privileged ports (<1024 except 0) and hubPort itself
    assert.equal((await proxy.startHostForward(devPort, 80)).ok, false);
    assert.equal((await proxy.startHostForward(devPort, hubPort)).ok, false);

    // 3. Paused POST request hitting early 404 completes cleanly without hanging socket
    const early404 = await new Promise<number>((resolveStatus, rejectReq) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path: '/upload',
          method: 'POST',
          headers: {
            Host: `missing-app.devport.localhost:${hubPort}`,
            Origin: `http://missing-app.devport.localhost:${hubPort}`,
            'Content-Type': 'application/octet-stream',
            'Content-Length': 1024,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on('error', rejectReq);
      req.write(Buffer.alloc(512, 0x61));
      req.end(Buffer.alloc(512, 0x62));
    });
    assert.equal(early404, 404);

    // 4. Client abort while openTunnel is awaiting destroys upstream socket immediately
    openedUpstreamSockets = [];
    delayOpenTunnelMs = 80;
    await new Promise<void>((resolveAbort) => {
      const req = http.request({
        host: '127.0.0.1',
        port: hubPort,
        path: '/slow',
        method: 'GET',
        headers: { Host: `web.devport.localhost:${hubPort}`, 'Sec-Fetch-Site': 'same-origin' },
      });
      req.on('error', () => {});
      req.end();
      setTimeout(() => {
        req.destroy();
        resolveAbort();
      }, 20);
    });
    await new Promise((r) => setTimeout(r, 110));
    delayOpenTunnelMs = 0;
    for (const s of openedUpstreamSockets) {
      assert.equal(s.destroyed, true, 'Upstream tunnel socket must be destroyed when client aborts early');
    }

    // 5. handlePortlessUpgrade rejects cross-port Origin and relays valid WS upgrades
    const badWsUpgrade = await new Promise<string>((resolveLine, rejectSock) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: hubPort }, () => {
        sock.write(
          `GET /hmr HTTP/1.1\r\nHost: web.devport.localhost:${hubPort}\r\nOrigin: http://localhost:3000\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        );
      });
      sock.once('data', (c) => {
        resolveLine(c.toString('latin1').split('\r\n', 1)[0] ?? '');
        sock.destroy();
      });
      sock.once('error', rejectSock);
    });
    assert.match(badWsUpgrade, /403/);

    const okWsUpgrade = await new Promise<string>((resolveData, rejectSock) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: hubPort }, () => {
        sock.write(
          `GET /hmr HTTP/1.1\r\nHost: web.devport.localhost:${hubPort}\r\nOrigin: http://web.devport.localhost:${hubPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        );
      });
      let acc = '';
      let sent = false;
      sock.on('data', (c) => {
        acc += c.toString('latin1');
        if (!sent && acc.includes('\r\n\r\n')) {
          sent = true;
          sock.write('HELLO_HMR');
        } else if (acc.includes('WS_UP:HELLO_HMR')) {
          sock.destroy();
          resolveData(acc);
        }
      });
      sock.once('error', rejectSock);
    });
    assert.match(okWsUpgrade, /101 Switching Protocols/);
    assert.match(okWsUpgrade, /WS_UP:HELLO_HMR/);
  } finally {
    await proxy.close();
    hostServer.closeAllConnections?.();
    devServer.closeAllConnections?.();
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => devServer.close(() => r()));
  }
});

test('DevPortProxyManager returns HTTP 504 and destroys tunnel socket when guest server stalls', async () => {
  // Guest server accepts the HTTP request and intentionally never sends response headers
  const stalledGuestServer = http.createServer((_req, _res) => {
    // Never respond
  });
  await new Promise<void>((r) => stalledGuestServer.listen(0, '127.0.0.1', r));
  const guestPort = (stalledGuestServer.address() as net.AddressInfo).port;

  let hubPort = 0;
  const openedTunnels: net.Socket[] = [];
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => hubPort,
    httpRequestTimeoutMs: 100,
    fetchGuestPorts: async () => [
      {
        port: guestPort,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 202,
        process: 'node',
        cmdline: 'node server.js',
        suggestedName: 'stalled',
      },
    ],
    openTunnel: async (port) => {
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      openedTunnels.push(socket);
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  const hostServer = http.createServer((req, res) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      res.writeHead(404);
      res.end();
      return;
    }
    void proxy.handlePortlessHttp(req, res, parsed);
  });
  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  hubPort = (hostServer.address() as net.AddressInfo).port;

  try {
    const t0 = Date.now();
    const response = await new Promise<{ status: number; body: string }>((resolveRes, rejectReq) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path: '/hang',
          method: 'GET',
          headers: { Host: `stalled.devport.localhost:${hubPort}`, 'Sec-Fetch-Site': 'same-origin' },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolveRes({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', rejectReq);
      req.end();
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(response.status, 504, 'Stalled guest server must produce HTTP 504');
    assert.match(response.body, /timed out/i);
    assert.ok(elapsedMs < 1500, `Expected 504 promptly after 100ms timeout, took ${elapsedMs}ms`);
    assert.equal(openedTunnels.length, 1);
    assert.equal(openedTunnels[0]!.destroyed, true, 'Upstream CONNECT tunnel socket must be destroyed on timeout');
  } finally {
    await proxy.close();
    hostServer.closeAllConnections?.();
    stalledGuestServer.closeAllConnections?.();
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => stalledGuestServer.close(() => r()));
  }
});

test('DevPortProxyManager destroys proxyReq and upstream tunnel when piped POST request emits error', async () => {
  const guestServer = http.createServer((req, _res) => {
    req.resume();
  });
  await new Promise<void>((r) => guestServer.listen(0, '127.0.0.1', r));
  const guestPort = (guestServer.address() as net.AddressInfo).port;

  const openedTunnels: net.Socket[] = [];
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => 1108,
    httpRequestTimeoutMs: 5_000,
    fetchGuestPorts: async () => [
      {
        port: guestPort,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 303,
        process: 'node',
        cmdline: 'node upload.js',
        suggestedName: 'upload',
      },
    ],
    openTunnel: async (port) => {
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      openedTunnels.push(socket);
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  // Synthetic IncomingMessage (PassThrough stream) and ServerResponse to deterministically emit req 'error' mid-POST
  const fakeReq = new PassThrough() as PassThrough & {
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    rawHeaders: string[];
  };
  fakeReq.method = 'POST';
  fakeReq.url = '/upload';
  fakeReq.headers = {
    host: 'upload.devport.localhost:1108',
    origin: 'http://upload.devport.localhost:1108',
    'content-type': 'application/octet-stream',
    'content-length': '1024',
  };
  fakeReq.rawHeaders = ['Host', 'upload.devport.localhost:1108', 'Origin', 'http://upload.devport.localhost:1108', 'Content-Length', '1024'];

  const fakeRes = new EventEmitter() as EventEmitter & {
    headersSent: boolean;
    writableEnded: boolean;
    destroyed: boolean;
    endCalls: number;
    writeHead: (code: number, headers?: http.OutgoingHttpHeaders) => void;
    end: () => void;
  };
  fakeRes.headersSent = false;
  fakeRes.writableEnded = false;
  fakeRes.destroyed = false;
  fakeRes.endCalls = 0;
  fakeRes.writeHead = () => {
    fakeRes.headersSent = true;
  };
  fakeRes.end = () => {
    fakeRes.endCalls += 1;
    fakeRes.writableEnded = true;
  };

  try {
    const handlePromise = proxy.handlePortlessHttp(
      fakeReq as unknown as http.IncomingMessage,
      fakeRes as unknown as http.ServerResponse,
      parsePortlessHost('upload.devport.localhost:1108')!,
    );

    // Wait for tunnel to open and piping to begin, then emit an error on the incoming POST stream
    const deadline = Date.now() + 2000;
    while (openedTunnels.length === 0 && Date.now() < deadline) {
      await new Promise<void>((r) => setTimeout(r, 10));
    }
    assert.equal(openedTunnels.length, 1);

    fakeReq.write(Buffer.alloc(128, 0x41));
    fakeReq.emit('error', new Error('simulated client upload abort'));

    await Promise.race([
      handlePromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('handlePortlessHttp did not settle after req error')), 2000),
      ),
    ]);

    assert.equal(openedTunnels[0]!.destroyed, true, 'Upstream tunnel socket must be destroyed on req error');
    assert.equal(fakeRes.writableEnded, true, 'Response must be ended when open on req error');
    assert.equal(fakeRes.endCalls, 1);
  } finally {
    await proxy.close();
    guestServer.closeAllConnections?.();
    await new Promise<void>((r) => guestServer.close(() => r()));
  }
});

test('DevPortProxyManager reuses pooled keep-alive CONNECT tunnels across sequential GET requests', async () => {
  const seenConnectionHeaders: Array<string | undefined> = [];
  const devServer = http.createServer((req, res) => {
    seenConnectionHeaders.push(req.headers.connection);
    const body = JSON.stringify({ ok: true, url: req.url });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  });
  await new Promise<void>((r) => devServer.listen(0, '127.0.0.1', r));
  const devPort = (devServer.address() as net.AddressInfo).port;

  let hubPort = 0;
  let openCount = 0;
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => 48100,
    getHubPort: () => hubPort,
    fetchGuestPorts: async () => [
      {
        port: devPort,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 401,
        process: 'vite',
        cmdline: 'vite',
        suggestedName: 'pooled',
      },
    ],
    openTunnel: async (port) => {
      openCount += 1;
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  const hostServer = http.createServer((req, res) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      res.writeHead(404);
      res.end();
      return;
    }
    void proxy.handlePortlessHttp(req, res, parsed);
  });
  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  hubPort = (hostServer.address() as net.AddressInfo).port;

  try {
    for (let i = 0; i < 15; i += 1) {
      const resp = await new Promise<{ status: number; body: string }>((resolveRes, rejectReq) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: hubPort,
            path: `/asset-${i}.js`,
            method: 'GET',
            headers: { Host: `${devPort}.devport.localhost:${hubPort}`, 'Sec-Fetch-Site': 'same-origin' },
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => {
              body += c;
            });
            res.on('end', () => resolveRes({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on('error', rejectReq);
        req.end();
      });
      assert.equal(resp.status, 200);
      assert.equal(JSON.parse(resp.body).url, `/asset-${i}.js`);
    }
    assert.equal(openCount, 1, 'Sequential GET requests must reuse a single pooled CONNECT tunnel');
    assert.ok(
      seenConnectionHeaders.every((h) => (h ?? '').toLowerCase() !== 'close'),
      `Expected HTTP/1.1 keep-alive without forced Connection: close, got: ${JSON.stringify(seenConnectionHeaders)}`,
    );
  } finally {
    await proxy.close();
    hostServer.closeAllConnections?.();
    devServer.closeAllConnections?.();
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => devServer.close(() => r()));
  }
});

test('DevPortProxyManager enforces maxSockets and maxFreeSockets per port and evicts pools on launcher port change, idle timeout, and close', async () => {
  const devServer = http.createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Length': '2' });
      res.end('ok');
    }, 35);
  });
  await new Promise<void>((r) => devServer.listen(0, '127.0.0.1', r));
  const devPort = (devServer.address() as net.AddressInfo).port;

  let hubPort = 0;
  let launcherPort = 48101;
  const openedSockets: net.Socket[] = [];
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => launcherPort,
    getHubPort: () => hubPort,
    poolMaxSockets: 2,
    poolMaxFreeSockets: 1,
    poolIdleTimeoutMs: 120,
    fetchGuestPorts: async () => [
      {
        port: devPort,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 402,
        process: 'vite',
        cmdline: 'vite',
        suggestedName: 'bounded',
      },
    ],
    openTunnel: async (port) => {
      await new Promise((r) => setTimeout(r, 15));
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      openedSockets.push(socket);
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  const hostServer = http.createServer((req, res) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      res.writeHead(404);
      res.end();
      return;
    }
    void proxy.handlePortlessHttp(req, res, parsed);
  });
  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  hubPort = (hostServer.address() as net.AddressInfo).port;

  const sendGet = (path: string) =>
    new Promise<number>((resolveStatus, rejectReq) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path,
          method: 'GET',
          headers: { Host: `${devPort}.devport.localhost:${hubPort}`, 'Sec-Fetch-Site': 'same-origin' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on('error', rejectReq);
      req.end();
    });

  try {
    // 1. Burst of 6 concurrent requests must never open more than maxSockets (2) tunnels
    const statuses = await Promise.all(Array.from({ length: 6 }, (_, i) => sendGet(`/burst-${i}`)));
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200]);
    assert.ok(
      openedSockets.length <= 2,
      `Expected at most maxSockets=2 tunnels opened, got ${openedSockets.length}`,
    );

    // 2. After burst settles, at most maxFreeSockets (1) idle tunnel remains open
    await new Promise((r) => setTimeout(r, 20));
    const aliveAfterBurst = openedSockets.filter((s) => !s.destroyed);
    assert.equal(
      aliveAfterBurst.length,
      1,
      `Expected at most maxFreeSockets=1 idle tunnel, got ${aliveAfterBurst.length}`,
    );

    // 3. Changing launcherPort evicts and destroys previous pooled sockets
    const beforeRotation = openedSockets.slice();
    launcherPort = 48102;
    assert.equal(await sendGet('/after-rotate'), 200);
    for (const oldSock of beforeRotation) {
      assert.equal(oldSock.destroyed, true, 'Old pooled socket must be destroyed on launcher port change');
    }
    const postRotationSock = openedSockets[openedSockets.length - 1]!;
    assert.equal(postRotationSock.destroyed, false);

    // 4. Idle agent eviction destroys unused pooled socket after poolIdleTimeoutMs
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(postRotationSock.destroyed, true, 'Idle pooled socket must be destroyed after poolIdleTimeoutMs');

    // 5. DevPortProxyManager.close() destroys any active/idle pooled sockets immediately
    assert.equal(await sendGet('/before-close'), 200);
    const beforeCloseSock = openedSockets[openedSockets.length - 1]!;
    assert.equal(beforeCloseSock.destroyed, false);
    await proxy.close();
    assert.equal(beforeCloseSock.destroyed, true, 'Pooled socket must be destroyed on close()');
  } finally {
    await proxy.close();
    hostServer.closeAllConnections?.();
    devServer.closeAllConnections?.();
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => devServer.close(() => r()));
  }
});

test('DevPortProxyManager retries stale pooled tunnel once for GET and HEAD and returns 502 without retrying POST', async () => {
  // Raw TCP server speaking HTTP/1.1 keep-alive so we can deterministically drop a reused
  // pooled connection on the next incoming request bytes (simulating a guest dev server restart).
  let dropNextRequestOnSocket: net.Socket | null = null;
  let lastAcceptedSocket: net.Socket | null = null;
  const rawServer = net.createServer((sock) => {
    lastAcceptedSocket = sock;
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      if (dropNextRequestOnSocket === sock) {
        dropNextRequestOnSocket = null;
        sock.destroy();
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const reqLine = buf.subarray(0, headerEnd).toString('latin1').split('\r\n', 1)[0] ?? '';
      const method = reqLine.split(' ')[0] ?? 'GET';
      buf = buf.subarray(headerEnd + 4);
      const body = method === 'HEAD' ? '' : JSON.stringify({ ok: true, method });
      const contentLen = method === 'HEAD' ? 2 : Buffer.byteLength(body);
      sock.write(
        `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${contentLen}\r\nConnection: keep-alive\r\n\r\n${body}`,
      );
    });
    sock.on('error', () => sock.destroy());
  });
  await new Promise<void>((r) => rawServer.listen(0, '127.0.0.1', r));
  const devPort = (rawServer.address() as net.AddressInfo).port;

  let hubPort = 0;
  let openCount = 0;
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => 48103,
    getHubPort: () => hubPort,
    fetchGuestPorts: async () => [
      {
        port: devPort,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 403,
        process: 'vite',
        cmdline: 'vite',
        suggestedName: 'retryable',
      },
    ],
    openTunnel: async (port) => {
      openCount += 1;
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  const hostServer = http.createServer((req, res) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      res.writeHead(404);
      res.end();
      return;
    }
    void proxy.handlePortlessHttp(req, res, parsed);
  });
  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  hubPort = (hostServer.address() as net.AddressInfo).port;

  const sendReq = (method: string, path: string, body?: string) =>
    new Promise<{ status: number; body: string }>((resolveRes, rejectReq) => {
      const headers: http.OutgoingHttpHeaders = {
        Host: `${devPort}.devport.localhost:${hubPort}`,
        Origin: `http://${devPort}.devport.localhost:${hubPort}`,
      };
      if (body !== undefined) {
        headers['Content-Length'] = Buffer.byteLength(body);
      }
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path,
          method,
          headers,
        },
        (res) => {
          let acc = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            acc += c;
          });
          res.on('end', () => resolveRes({ status: res.statusCode ?? 0, body: acc }));
        },
      );
      req.on('error', rejectReq);
      if (body !== undefined) req.write(body);
      req.end();
    });

  try {
    // 1. Prime the pool with an initial GET (opens tunnel #1)
    assert.equal((await sendReq('GET', '/prime')).status, 200);
    assert.equal(openCount, 1);

    // 2. Make tunnel #1 drop on next request; GET must retry once on fresh tunnel #2 and succeed
    dropNextRequestOnSocket = lastAcceptedSocket;
    const retriedGet = await sendReq('GET', '/after-restart-get');
    assert.equal(retriedGet.status, 200);
    assert.equal(openCount, 2, 'GET on stale pooled socket must retry once on a fresh tunnel');

    // 3. Make tunnel #2 drop on next request; HEAD must retry once on fresh tunnel #3 and succeed
    dropNextRequestOnSocket = lastAcceptedSocket;
    const retriedHead = await sendReq('HEAD', '/after-restart-head');
    assert.equal(retriedHead.status, 200);
    assert.equal(openCount, 3, 'HEAD on stale pooled socket must retry once on a fresh tunnel');

    // 4. Make tunnel #3 drop on next request; POST must NOT retry and must return 502
    dropNextRequestOnSocket = lastAcceptedSocket;
    const failedPost = await sendReq('POST', '/mutate', '{"x":1}');
    assert.equal(failedPost.status, 502, 'POST on stale pooled socket must return 502 without retrying');
    assert.equal(openCount, 3, 'POST must not automatically retry on a new tunnel');
  } finally {
    await proxy.close();
    hostServer.closeAllConnections?.();
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => rawServer.close(() => r()));
  }
});

test('DevPortProxyManager allocates dedicated tunnels for handlePortlessUpgrade and startHostForward', async () => {
  const tcpServer = net.createServer((sock) => {
    sock.on('data', (chunk) => {
      const text = chunk.toString('latin1');
      if (text.startsWith('GET /ws ')) {
        sock.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
        );
      } else if (text.startsWith('GET /http ')) {
        sock.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok');
      } else {
        sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk]));
      }
    });
    sock.on('error', () => sock.destroy());
  });
  await new Promise<void>((r) => tcpServer.listen(0, '127.0.0.1', r));
  const targetPort = (tcpServer.address() as net.AddressInfo).port;

  let hubPort = 0;
  let openCount = 0;
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => 48104,
    getHubPort: () => hubPort,
    fetchGuestPorts: async () => [
      {
        port: targetPort,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 404,
        process: 'node',
        cmdline: 'node',
        suggestedName: 'dedicated',
      },
    ],
    openTunnel: async (port) => {
      openCount += 1;
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  const hostServer = http.createServer((req, res) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      res.writeHead(404);
      res.end();
      return;
    }
    void proxy.handlePortlessHttp(req, res, parsed);
  });
  hostServer.on('upgrade', (req, socket, head) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      socket.destroy();
      return;
    }
    void proxy.handlePortlessUpgrade(req, socket, head, parsed);
  });
  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  hubPort = (hostServer.address() as net.AddressInfo).port;

  try {
    // 1. Prime HTTP pool (tunnel #1)
    await new Promise<void>((resolveReq, rejectReq) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path: '/http',
          method: 'GET',
          headers: { Host: `${targetPort}.devport.localhost:${hubPort}`, 'Sec-Fetch-Site': 'same-origin' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolveReq());
        },
      );
      req.on('error', rejectReq);
      req.end();
    });
    assert.equal(openCount, 1);

    // 2. WebSocket upgrade allocates dedicated tunnel #2 (does not reuse HTTP pool)
    const wsPayload = await new Promise<string>((resolveWs, rejectWs) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: hubPort }, () => {
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: ${targetPort}.devport.localhost:${hubPort}\r\nOrigin: http://${targetPort}.devport.localhost:${hubPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        );
      });
      let acc = '';
      let sent = false;
      sock.on('data', (c) => {
        acc += c.toString('latin1');
        if (!sent && acc.includes('\r\n\r\n')) {
          sent = true;
          sock.write('PING_WS');
        } else if (acc.includes('ECHO:PING_WS')) {
          sock.destroy();
          resolveWs(acc);
        }
      });
      sock.once('error', rejectWs);
    });
    assert.match(wsPayload, /101 Switching Protocols/);
    assert.match(wsPayload, /ECHO:PING_WS/);
    assert.equal(openCount, 2, 'WebSocket upgrade must open a dedicated tunnel');

    // 3. startHostForward allocates dedicated tunnel #3 for raw TCP traffic
    const fwd = await proxy.startHostForward(targetPort, 0);
    assert.equal(fwd.ok, true);
    assert.ok(typeof fwd.hostPort === 'number' && fwd.hostPort > 0);
    const tcpEcho = await new Promise<string>((resolveTcp, rejectTcp) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: fwd.hostPort! }, () => {
        sock.write('RAW_TCP_DATA');
      });
      sock.once('data', (c) => {
        sock.destroy();
        resolveTcp(c.toString('latin1'));
      });
      sock.once('error', rejectTcp);
    });
    assert.equal(tcpEcho, 'ECHO:RAW_TCP_DATA');
    assert.equal(openCount, 3, 'startHostForward must open a dedicated tunnel');
  } finally {
    await proxy.close();
    hostServer.closeAllConnections?.();
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => tcpServer.close(() => r()));
  }
});

test('DevPortProxyManager coalesces concurrent discoverPorts and resolvePortForHost bursts after cache expiry', async () => {
  let fetchCount = 0;
  const gate: { release: (() => void) | null } = { release: null };
  const discovered = [
    {
      port: 5173,
      bind: '127.0.0.1',
      protocol: 'tcp' as const,
      pid: 101,
      process: 'vite',
      cmdline: 'vite --port 5173',
      suggestedName: 'frontend',
    },
  ];

  const proxy = new DevPortProxyManager({
    getLauncherPort: () => 48081,
    getHubPort: () => 18789,
    fetchGuestPorts: async () => {
      fetchCount += 1;
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      return discovered;
    },
  });

  try {
    const burst = Promise.all([
      proxy.discoverPorts(false),
      proxy.discoverPorts(false),
      proxy.discoverPorts(true),
      proxy.resolvePortForHost({ label: '5173', directPort: 5173 }),
      proxy.resolvePortForHost({ label: 'frontend', directPort: null }),
      proxy.resolvePortForHost({ label: 'frontend', directPort: null }),
    ]);

    // Wait a microtask tick so all callers enter discoverPortsWithMeta while fetch is in-flight
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCount, 1, 'concurrent callers must share one in-flight fetch');
    gate.release?.();

    const [p1, p2, p3, directPort, aliasPort1, aliasPort2] = await burst;
    assert.equal(fetchCount, 1);
    assert.deepEqual(p1, discovered);
    assert.deepEqual(p2, discovered);
    assert.deepEqual(p3, discovered);
    assert.equal(directPort, 5173);
    assert.equal(aliasPort1, 5173);
    assert.equal(aliasPort2, 5173);
  } finally {
    await proxy.close();
  }
});

test('DevPortProxyManager skips redundant fresh retry on miss after fresh fetch and coalesces warm-cache miss retries', async () => {
  let fetchCount = 0;
  const gate: { release: (() => void) | null } = { release: null };
  let currentPorts: Array<{
    port: number;
    bind: string;
    protocol: 'tcp';
    pid: number | null;
    process: string;
    cmdline: string;
    suggestedName: string;
  }> = [
    {
      port: 3000,
      bind: '127.0.0.1',
      protocol: 'tcp',
      pid: 200,
      process: 'node',
      cmdline: 'node server.js',
      suggestedName: 'api',
    },
  ];

  const proxy = new DevPortProxyManager({
    getLauncherPort: () => 48081,
    getHubPort: () => 18789,
    fetchGuestPorts: async () => {
      fetchCount += 1;
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      return currentPorts;
    },
  });

  try {
    // 1. Cold/expired cache: K=8 concurrent misses for missing port & alias must trigger only 1 fetch (not 2K)
    const coldMissBurst = Promise.all([
      proxy.resolvePortForHost({ label: '9999', directPort: 9999 }),
      proxy.resolvePortForHost({ label: '9999', directPort: 9999 }),
      proxy.resolvePortForHost({ label: '9999', directPort: 9999 }),
      proxy.resolvePortForHost({ label: '9999', directPort: 9999 }),
      proxy.resolvePortForHost({ label: 'missing-app', directPort: null }),
      proxy.resolvePortForHost({ label: 'missing-app', directPort: null }),
      proxy.resolvePortForHost({ label: 'missing-app', directPort: null }),
      proxy.resolvePortForHost({ label: 'missing-app', directPort: null }),
    ]);

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCount, 1);
    gate.release?.();
    const coldResults = await coldMissBurst;
    assert.deepEqual(coldResults, [null, null, null, null, null, null, null, null]);
    assert.equal(
      fetchCount,
      1,
      'expired-cache miss burst must not trigger fallback discoverPorts(true) calls',
    );

    // 2. Warm cache: a new server starts on port 5173; K=4 concurrent misses coalesce fallback fresh fetch into 1 RPC
    currentPorts = [
      ...currentPorts,
      {
        port: 5173,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 201,
        process: 'vite',
        cmdline: 'vite --port 5173',
        suggestedName: 'web',
      },
    ];
    gate.release = null;
    const releaseWarmFetch = () => {
      gate.release?.();
    };

    const warmMissBurst = Promise.all([
      proxy.resolvePortForHost({ label: '5173', directPort: 5173 }),
      proxy.resolvePortForHost({ label: '5173', directPort: 5173 }),
      proxy.resolvePortForHost({ label: 'web', directPort: null }),
      proxy.resolvePortForHost({ label: 'web', directPort: null }),
    ]);

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCount, 2, 'warm-cache miss burst must coalesce fallback fresh fetch to 1 RPC');
    releaseWarmFetch();
    const warmResults = await warmMissBurst;
    assert.deepEqual(warmResults, [5173, 5173, 5173, 5173]);
    assert.equal(fetchCount, 2);
  } finally {
    await proxy.close();
  }
});

test('DevPortProxyManager stamps cachedPorts.at with fetch completion time so slow fetches keep full 2s TTL', async (t) => {
  let fakeNow = 10_000;
  t.mock.method(Date, 'now', () => fakeNow);

  let fetchCount = 0;
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => 48081,
    getHubPort: () => 18789,
    fetchGuestPorts: async () => {
      fetchCount += 1;
      // Simulate a slow 1,800ms guest response
      fakeNow += 1_800;
      return [
        {
          port: 4173,
          bind: '127.0.0.1',
          protocol: 'tcp',
          pid: 300,
          process: 'vite',
          cmdline: 'vite preview --port 4173',
          suggestedName: 'preview',
        },
      ];
    },
  });

  try {
    const first = await proxy.discoverPorts(false);
    assert.equal(first.length, 1);
    assert.equal(fetchCount, 1);

    // 1,500ms after completion (3,300ms after start) must still hit the 2s post-completion TTL
    fakeNow += 1_500;
    const second = await proxy.discoverPorts(false);
    assert.equal(second.length, 1);
    assert.equal(fetchCount, 1, 'request within 2s after slow fetch completion must hit cache');

    // 2,000ms after completion must expire and trigger a fresh fetch
    fakeNow += 500;
    const third = await proxy.discoverPorts(false);
    assert.equal(third.length, 1);
    assert.equal(fetchCount, 2, 'request at or after 2s post-completion TTL must refresh');
  } finally {
    await proxy.close();
  }
});

test('DevPortProxyManager resets cached and in-flight discovery state when getLauncherPort changes', async () => {
  let launcherPort: number | null = 48081;
  let fetchCount = 0;
  const gate: { releaseFirst: (() => void) | null } = { releaseFirst: null };

  const proxy = new DevPortProxyManager({
    getLauncherPort: () => launcherPort,
    getHubPort: () => 18789,
    fetchGuestPorts: async () => {
      fetchCount += 1;
      const seenLauncherPort = launcherPort;
      if (fetchCount === 1) {
        await new Promise<void>((resolve) => {
          gate.releaseFirst = resolve;
        });
      }
      return [
        {
          port: seenLauncherPort === 48081 ? 3001 : 3002,
          bind: '127.0.0.1',
          protocol: 'tcp',
          pid: seenLauncherPort ?? 0,
          process: 'node',
          cmdline: 'node app.js',
          suggestedName: seenLauncherPort === 48081 ? 'old-vm' : 'new-vm',
        },
      ];
    },
  });

  try {
    // Start an in-flight discovery on launcher port 48081
    const firstPromise = proxy.discoverPorts(false);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCount, 1);

    // Simulate VM restart with a new launcher port while the old fetch is still in-flight
    launcherPort = 49081;
    const secondPorts = await proxy.discoverPorts(false);
    assert.equal(fetchCount, 2, 'launcher port change must bypass stale in-flight discovery');
    assert.equal(secondPorts[0]?.port, 3002);

    // Complete the stale first fetch; it must not overwrite the new VM's cache
    gate.releaseFirst?.();
    await firstPromise;

    const cachedAfterRestart = await proxy.discoverPorts(false);
    assert.equal(fetchCount, 2, 'new VM discovery result must remain cached');
    assert.equal(
      cachedAfterRestart[0]?.port,
      3002,
      'stale in-flight fetch must not overwrite cache after launcher port change',
    );
  } finally {
    await proxy.close();
  }
});

test('DevPortProxyManager enforces poolMaxQueueSize (503), poolQueueTimeoutMs (504), and eager disconnect eviction from waitQueue', async () => {
  const heldResponses: http.ServerResponse[] = [];
  const devServer = http.createServer((_req, res) => {
    heldResponses.push(res);
  });
  await new Promise<void>((r) => devServer.listen(0, '127.0.0.1', r));
  const devPort = (devServer.address() as net.AddressInfo).port;

  let hubPort = 0;
  let openCount = 0;
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => 48105,
    getHubPort: () => hubPort,
    poolMaxSockets: 1,
    poolMaxFreeSockets: 1,
    poolMaxQueueSize: 1,
    poolQueueTimeoutMs: 120,
    httpRequestTimeoutMs: 5_000,
    fetchGuestPorts: async () => [
      {
        port: devPort,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 405,
        process: 'vite',
        cmdline: 'vite',
        suggestedName: 'saturated',
      },
    ],
    openTunnel: async (port) => {
      openCount += 1;
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  const hostServer = http.createServer((req, res) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      res.writeHead(404);
      res.end();
      return;
    }
    void proxy.handlePortlessHttp(req, res, parsed);
  });
  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  hubPort = (hostServer.address() as net.AddressInfo).port;

  const getWaitQueue = (): unknown[] => {
    const portAgents = (
      proxy as unknown as {
        portAgents: Map<number, { agent: { waitQueue: unknown[] }; activeRequests: number }>;
      }
    ).portAgents;
    return portAgents.get(devPort)?.agent.waitQueue ?? [];
  };

  const sendGet = (path: string) =>
    new Promise<{ status: number; body: string }>((resolveRes, rejectReq) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path,
          method: 'GET',
          headers: { Host: `${devPort}.devport.localhost:${hubPort}`, 'Sec-Fetch-Site': 'same-origin' },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            body += c;
          });
          res.on('end', () => resolveRes({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', rejectReq);
      req.end();
    });

  try {
    // 1. Occupy the single pooled tunnel with an active stalled request
    const activeReqPromise = sendGet('/occupy');
    const waitStart = Date.now();
    while (heldResponses.length < 1 && Date.now() - waitStart < 1_000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(heldResponses.length, 1, 'Expected active request to reach upstream dev server');
    assert.equal(openCount, 1);

    // 2. Fill waitQueue to poolMaxQueueSize=1, then send an overflow request -> immediate 503
    const queuedForTimeout = sendGet('/queued-timeout');
    const qStart = Date.now();
    while (getWaitQueue().length < 1 && Date.now() - qStart < 1_000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(getWaitQueue().length, 1, 'Expected 1 entry in waitQueue');

    const overflowRes = await sendGet('/overflow');
    assert.equal(overflowRes.status, 503, 'Overflow request must fail fast with HTTP 503');
    assert.equal(
      getWaitQueue().length,
      1,
      'Overflow request must not grow waitQueue beyond poolMaxQueueSize',
    );

    // 3. Queued request times out after poolQueueTimeoutMs -> HTTP 504 without opening another tunnel
    const timedOutRes = await queuedForTimeout;
    assert.equal(timedOutRes.status, 504, 'Stalled queued request must time out with HTTP 504');
    assert.equal(getWaitQueue().length, 0, 'Timed-out entry must be removed from waitQueue');
    assert.equal(openCount, 1, 'Queue timeout must not retry or open extra tunnels');

    // 4. Enqueue another request and abort the client before the active tunnel finishes -> eager eviction
    const abortedReq = http.request({
      host: '127.0.0.1',
      port: hubPort,
      path: '/queued-abort',
      method: 'GET',
      headers: { Host: `${devPort}.devport.localhost:${hubPort}`, 'Sec-Fetch-Site': 'same-origin' },
    });
    abortedReq.on('error', () => {
      // Expected on client-initiated destroy
    });
    abortedReq.end();

    const abortWaitStart = Date.now();
    while (getWaitQueue().length < 1 && Date.now() - abortWaitStart < 1_000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(getWaitQueue().length, 1, 'Expected aborted candidate in waitQueue');

    abortedReq.destroy();

    const evictWaitStart = Date.now();
    while (getWaitQueue().length > 0 && Date.now() - evictWaitStart < 1_000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(
      getWaitQueue().length,
      0,
      'Disconnected queued client must be evicted from waitQueue immediately while active tunnel is still busy',
    );

    // Release the active request and verify clean completion
    heldResponses[0]!.writeHead(200, { 'Content-Length': '2' });
    heldResponses[0]!.end('ok');
    const activeRes = await activeReqPromise;
    assert.equal(activeRes.status, 200);
  } finally {
    for (const r of heldResponses) {
      if (!r.writableEnded) r.destroy();
    }
    await proxy.close();
    hostServer.closeAllConnections?.();
    devServer.closeAllConnections?.();
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => devServer.close(() => r()));
  }
});

test('DevPortProxyManager settles premature proxyRes close, resets activeRequests to 0, and allows idle eviction', async () => {
  // Raw TCP server that sends HTTP 200 headers promising 100 bytes, sends 5 bytes, then destroys the socket.
  const rawServer = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: keep-alive\r\n\r\nhello');
      setTimeout(() => {
        sock.destroy();
      }, 15);
    });
    sock.on('error', () => sock.destroy());
  });
  await new Promise<void>((r) => rawServer.listen(0, '127.0.0.1', r));
  const devPort = (rawServer.address() as net.AddressInfo).port;

  let hubPort = 0;
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => 48106,
    getHubPort: () => hubPort,
    poolIdleTimeoutMs: 100,
    fetchGuestPorts: async () => [
      {
        port: devPort,
        bind: '127.0.0.1',
        protocol: 'tcp',
        pid: 406,
        process: 'vite',
        cmdline: 'vite',
        suggestedName: 'premature-close',
      },
    ],
    openTunnel: async (port) => {
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  let handlePromise: Promise<void> | null = null;
  const hostServer = http.createServer((req, res) => {
    const parsed = parsePortlessHost(req.headers.host);
    if (!parsed) {
      res.writeHead(404);
      res.end();
      return;
    }
    handlePromise = proxy.handlePortlessHttp(req, res, parsed);
  });
  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  hubPort = (hostServer.address() as net.AddressInfo).port;

  try {
    await new Promise<void>((resolveReq) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hubPort,
          path: '/truncated',
          method: 'GET',
          headers: { Host: `${devPort}.devport.localhost:${hubPort}`, 'Sec-Fetch-Site': 'same-origin' },
        },
        (res) => {
          res.resume();
          res.on('close', () => resolveReq());
          res.on('end', () => resolveReq());
        },
      );
      req.on('error', () => resolveReq());
      req.end();
    });

    assert.ok(handlePromise, 'Expected handlePortlessHttp to be invoked');
    await Promise.race([
      handlePromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('handlePortlessHttp hung after premature proxyRes close')), 1_000),
      ),
    ]);

    const portAgents = (
      proxy as unknown as {
        portAgents: Map<number, { activeRequests: number; destroyed: boolean }>;
      }
    ).portAgents;
    const entry = portAgents.get(devPort);
    assert.ok(entry, 'Expected portAgent entry before idle timeout');
    assert.equal(entry.activeRequests, 0, 'activeRequests must return to 0 after premature proxyRes close');

    await new Promise((r) => setTimeout(r, 180));
    assert.equal(
      portAgents.has(devPort),
      false,
      'PortAgentEntry must be evicted after poolIdleTimeoutMs once activeRequests reaches 0',
    );
  } finally {
    await proxy.close();
    hostServer.closeAllConnections?.();
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => rawServer.close(() => r()));
  }
});

test('ArtifactBackendSupervisor settles proxyRequest when upstream closes proxyRes prematurely', async () => {
  const rawServer = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\npart');
      setTimeout(() => {
        sock.destroy();
      }, 15);
    });
    sock.on('error', () => sock.destroy());
  });
  await new Promise<void>((r) => rawServer.listen(0, '127.0.0.1', r));
  const backendPort = (rawServer.address() as net.AddressInfo).port;

  const supervisor = new ArtifactBackendSupervisor({
    isContainerOnline: () => true,
    execInContainer: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    openGuestTunnel: async () => {
      const socket = await new Promise<net.Socket>((resolveConn, rejectConn) => {
        const s = net.createConnection({ host: '127.0.0.1', port: backendPort }, () => resolveConn(s));
        s.once('error', rejectConn);
      });
      return { socket, initialData: Buffer.alloc(0) };
    },
  });

  // Seed a running backend entry pointing at our raw TCP server
  let hostServer: http.Server | null = null;
  try {
    (
      supervisor as unknown as {
        entries: Map<
          string,
          {
            phase: 'idle' | 'starting' | 'running' | 'stopping';
            running: {
              artifactId: string;
              version: number;
              port: number;
              pidFile: string;
              idleSleepMs: number;
              lastActivityAt: number;
              startedAt: number;
              activeRequests: number;
            } | null;
            starting: null;
            transitionChain: Promise<void>;
          }
        >;
      }
    ).entries.set('art-premature', {
      phase: 'running',
      running: {
        artifactId: 'art-premature',
        version: 1,
        port: backendPort,
        pidFile: '/tmp/nonexistent.pid',
        idleSleepMs: 60_000,
        lastActivityAt: Date.now(),
        startedAt: Date.now(),
        activeRequests: 0,
      },
      starting: null,
      transitionChain: Promise.resolve(),
    });

    let proxyPromise: Promise<void> | null = null;
    hostServer = http.createServer((req, res) => {
      proxyPromise = supervisor.proxyRequest(
        req,
        res,
        'art-premature',
        1,
        { runtime: 'node', entry: 'server.js' },
        '/truncated',
      );
    });
    await new Promise<void>((r) => hostServer!.listen(0, '127.0.0.1', r));
    const hostPort = (hostServer.address() as net.AddressInfo).port;

    await new Promise<void>((resolveReq) => {
      const req = http.request({ host: '127.0.0.1', port: hostPort, path: '/truncated', method: 'GET' }, (res) => {
        res.resume();
        res.on('close', () => resolveReq());
        res.on('end', () => resolveReq());
      });
      req.on('error', () => resolveReq());
      req.end();
    });

    assert.ok(proxyPromise, 'Expected supervisor.proxyRequest to be invoked');
    await Promise.race([
      proxyPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('ArtifactBackendSupervisor.proxyRequest hung on premature close')), 1_000),
      ),
    ]);
  } finally {
    await supervisor.stopAll();
    if (hostServer) {
      hostServer.closeAllConnections?.();
      await new Promise<void>((r) => hostServer!.close(() => r()));
    }
    await new Promise<void>((r) => rawServer.close(() => r()));
  }
});
