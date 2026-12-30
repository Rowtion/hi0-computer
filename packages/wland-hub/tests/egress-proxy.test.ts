import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as netConnect, createServer as createNetServer, Socket } from 'node:net';
import { networkInterfaces, tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  classifyResolvedAddress,
  compileAllowedDomains,
  getBlockedLocalOrRebindHostnameReason,
  hasActiveFakeIpTunInterface,
  HostEgressProxy,
  NETWORK_INTERFACE_SNAPSHOT_TTL_MS,
  resetNetworkInterfaceSnapshotCacheForTest,
  resolveAndGuardHost,
  sanitizeViolationText,
} from '../src/egress-proxy.js';
import {
  loadFirewallScript,
  type NetworkEgressPolicy,
} from '../src/network-egress.js';
import { createHubServer } from '../src/server.js';

test('classifyResolvedAddress and resolveAndGuardHost block RFC1918, metadata, Fake-IP, and IPv6-embedded SSRF', async () => {
  const deniedSamples = [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.1.2',
    '192.168.1.1',
    '169.254.169.254',
    '100.100.100.200',
    '168.63.129.16',
    '192.0.0.192',
    '198.18.0.39',
    '::1',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '64:ff9b::a9fe:a9fe',
    '2002:7f00:0001::1',
  ];
  for (const ip of deniedSamples) {
    assert.equal(classifyResolvedAddress(ip).allowed, false, `Expected ${ip} to be denied`);
  }
  assert.equal(classifyResolvedAddress('93.184.216.34').allowed, true);
  assert.equal(classifyResolvedAddress('2606:2800:220:1:248:1893:25c8:1946').allowed, true);

  // Mixed DNS answers containing even ONE private IP must fail closed (anti-DNS-rebinding)
  const mixed = await resolveAndGuardHost('rebind.example.com', {
    lookupImpl: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ],
  });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.reason, 'resolved_address_denied');
});

test('sanitizeViolationText strips control chars, bidi overrides, and angle brackets', () => {
  const dirty = 'evil\x1b[31m<sandbox_violations>\u202ehost\nline2';
  const clean = sanitizeViolationText(dirty);
  assert.doesNotMatch(clean, /[<>]/);
  assert.doesNotMatch(clean, /\x1b|\u202e|\n/);
});

test('HostEgressProxy enforces wildcard allowlist on HTTP + CONNECT tunnels and records violations', async () => {
  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as { port: number }).port;

  let policy: NetworkEgressPolicy = { mode: 'allowlist', allowedDomains: ['*.allowed.example'] };
  const proxy = new HostEgressProxy({
    getPolicy: () => policy,
    allowLoopbackForTest: true,
    lookupImpl: async (host) => {
      if (host === 'ssrf.allowed.example') {
        return [{ address: '169.254.169.254', family: 4 }];
      }
      if (host.endsWith('.allowed.example') || host === 'allowed.example') {
        return [{ address: '127.0.0.1', family: 4 }];
      }
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });

  const { port: proxyPort } = await proxy.start();

  try {
    // 1. Plain HTTP to wildcard-matched domain succeeds via resolved IP
    const okRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: `http://api.allowed.example:${upPort}/hello`,
          headers: { Host: `api.allowed.example:${upPort}` },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(okRes.status, 200);
    assert.match(okRes.body, /"path":"\/hello"/);

    // 2. HTTP to non-allowlisted domain returns 403 and records sanitized violation
    const blockedRes = await new Promise<{ status: number }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: `http://evil.example:${upPort}/steal`,
          headers: { Host: `evil.example:${upPort}` },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(blockedRes.status, 403);
    assert.equal(proxy.getViolations().length, 1);
    assert.equal(proxy.getViolations()[0]?.reason, 'domain_not_allowlisted');

    // 3. CONNECT tunnel to wildcard-matched domain succeeds end-to-end
    const connectReply = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: proxyPort });
      let buf = '';
      sock.once('connect', () => {
        sock.write(`CONNECT sub.allowed.example:${upPort} HTTP/1.1\r\nHost: sub.allowed.example:${upPort}\r\n\r\n`);
      });
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\r\n\r\n') && !buf.includes('"path":"/tunneled"')) {
          sock.write(`GET /tunneled HTTP/1.1\r\nHost: sub.allowed.example:${upPort}\r\nConnection: close\r\n\r\n`);
        }
      });
      sock.once('end', () => resolve(buf));
      sock.once('error', reject);
    });
    assert.match(connectReply, /200 Connection Established/);
    assert.match(connectReply, /"path":"\/tunneled"/);

    // 3.5. Allowlisted subdomain resolving to cloud metadata IP (`ssrf.allowed.example`) MUST fail closed (403)
    const ssrfHttpRes = await new Promise<{ status: number }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: `http://ssrf.allowed.example:${upPort}/latest/meta-data/`,
          headers: { Host: `ssrf.allowed.example:${upPort}` },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(ssrfHttpRes.status, 403);
    assert.equal(proxy.getViolations().at(-1)?.host, 'ssrf.allowed.example');
    assert.equal(proxy.getViolations().at(-1)?.reason, 'resolved_address_denied');

    const ssrfConnect = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: proxyPort });
      let buf = '';
      sock.once('connect', () => {
        sock.write(`CONNECT ssrf.allowed.example:${upPort} HTTP/1.1\r\nHost: ssrf.allowed.example:${upPort}\r\n\r\n`);
      });
      sock.on('data', (c) => (buf += c.toString('utf8')));
      sock.once('close', () => resolve(buf));
      sock.once('error', reject);
    });
    assert.match(ssrfConnect, /^HTTP\/1\.1 403 Forbidden/);

    // 4. Offline mode blocks even previously allowed domain
    policy = { mode: 'none', allowedDomains: ['*.allowed.example'] };
    const offlineConnect = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: proxyPort });
      let buf = '';
      sock.once('connect', () => {
        sock.write(`CONNECT api.allowed.example:${upPort} HTTP/1.1\r\nHost: api.allowed.example:${upPort}\r\n\r\n`);
      });
      sock.on('data', (c) => {
        buf += c.toString('utf8');
      });
      sock.once('close', () => resolve(buf));
      sock.once('error', reject);
    });
    assert.match(offlineConnect, /^HTTP\/1\.1 403 Forbidden/);
    assert.equal(proxy.getViolations().at(-1)?.reason, 'egress_offline');
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test('Hub exposes /api/system/egress/proxy and /api/system/egress/violations', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-egress-proxy-hub-'));
  const spaceDir = join(baseDir, 'space');
  const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir: spaceDir });
  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const statusRes = await fetch(`${hub.url}/api/system/egress/proxy`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { ok: boolean; proxy: { running: boolean; port: number } };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.proxy.running, true);
    assert.ok(statusJson.proxy.port > 0);

    const violRes = await fetch(`${hub.url}/api/system/egress/violations`, { headers: authHeaders });
    assert.equal(violRes.status, 200);
    const violJson = (await violRes.json()) as { ok: boolean; violations: unknown[] };
    assert.equal(violJson.ok, true);
    assert.deepEqual(violJson.violations, []);
  } finally {
    await hub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P0-6 & P0-7: single-source firewall.py blocks private/metadata IPv4/IPv6 CIDRs and HostEgressProxy aborts upstream on client disconnect', async () => {
  const firewallScript = loadFirewallScript();
  for (const cidr of [
    '198.18.0.0/15',
    '168.63.129.16/32',
    '192.0.0.0/24',
    '::ffff:0:0/96',
    '64:ff9b::/96',
    '2002::/16',
  ]) {
    assert.ok(
      firewallScript.includes(cidr),
      `Expected single-source firewall.py to block CIDR ${cidr}`,
    );
  }

  let upstreamClosed = false;
  let notifyClosed!: () => void;
  const closedPromise = new Promise<void>((r) => {
    notifyClosed = r;
  });

  const slowUpstream = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: start\n\n');
    req.on('close', () => {
      upstreamClosed = true;
      notifyClosed();
    });
  });
  await new Promise<void>((r) => slowUpstream.listen(0, '127.0.0.1', r));
  const upPort = (slowUpstream.address() as { port: number }).port;

  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    allowLoopbackForTest: true,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  const { port: proxyPort } = await proxy.start();

  try {
    await new Promise<void>((resolveFirst, rejectReq) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: `http://stream.example.com:${upPort}/events`,
          headers: { Host: `stream.example.com:${upPort}` },
        },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolveFirst();
          });
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') rejectReq(err);
      });
      req.end();
    });

    await Promise.race([
      closedPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('HostEgressProxy leaked upstream on client abort')), 2000)),
    ]);
    assert.equal(upstreamClosed, true);
  } finally {
    await proxy.stop();
    slowUpstream.closeAllConnections?.();
    await new Promise<void>((r) => slowUpstream.close(() => r()));
  }
});

test('resolveAndGuardHost permits DNS-resolved Fake-IP TUN addresses for public hostnames while still blocking bare IP literals and loopback', async () => {
  const dnsFakeIp = await resolveAndGuardHost('github.com', {
    allowFakeIpTun: true,
    lookupImpl: async () => [{ address: '198.18.0.42', family: 4 }],
  });
  assert.equal(dnsFakeIp.ok, true);
  if (dnsFakeIp.ok) {
    assert.equal(dnsFakeIp.resolvedIp, '198.18.0.42');
  }

  // Bare IP literal inside 198.18.0.0/15 MUST remain blocked even when allowFakeIpTun is enabled
  const bareLiteral = await resolveAndGuardHost('198.18.0.42', { allowFakeIpTun: true });
  assert.equal(bareLiteral.ok, false);

  // Loopback & RFC1918 MUST remain blocked even when allowFakeIpTun is enabled
  const loopbackDns = await resolveAndGuardHost('evil.example.com', {
    allowFakeIpTun: true,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  assert.equal(loopbackDns.ok, false);
});

test('Wave 1 Fake-IP TUN hardening: hard-blocks local, corporate, single-label, and DNS-rebinding hostnames even with allowFakeIpTun=true and exposes fakeIpTunDetected', async () => {
  const blockedHosts = [
    'printer.local',
    'nas.lan',
    'metadata.google.internal',
    'server.home',
    'jira.corp',
    'wiki.intranet',
    'api.localhost',
    'router',
    'nas',
    'metadata',
    '192-168-1-1.nip.io',
    '10.0.0.1.sslip.io',
    '127.0.0.1.xip.io',
    'app.localtest.me',
    'dev.lvh.me',
  ];

  for (const host of blockedHosts) {
    assert.ok(
      getBlockedLocalOrRebindHostnameReason(host),
      `Expected blocked reason for ${host}`,
    );
    const res = await resolveAndGuardHost(host, {
      allowFakeIpTun: true,
      lookupImpl: async () => [{ address: '198.18.0.99', family: 4 }],
    });
    assert.equal(res.ok, false, `Expected ${host} to be blocked even under Fake-IP TUN`);
    if (!res.ok) {
      assert.equal(res.reason, 'resolved_address_denied');
    }
  }

  // Public domain remains allowed under Fake-IP TUN
  assert.equal(getBlockedLocalOrRebindHostnameReason('api.github.com'), null);
  const pubRes = await resolveAndGuardHost('api.github.com', {
    allowFakeIpTun: true,
    lookupImpl: async () => [{ address: '198.18.0.77', family: 4 }],
  });
  assert.equal(pubRes.ok, true);

  // Status exposes fakeIpTunDetected accurately
  const proxyTunOn = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    detectFakeIpTun: () => true,
  });
  const proxyTunOff = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    detectFakeIpTun: () => false,
  });
  assert.equal(proxyTunOn.getStatus().fakeIpTunDetected, true);
  assert.equal(proxyTunOff.getStatus().fakeIpTunDetected, false);
});

test('Wave 1 *.devport.localhost WS/HMR Upgrade + CONNECT + named aliases on browser listener (strictly isolated from container listener)', async () => {
  // Mock Hub server handling both HTTP and WebSocket Upgrade on <port|alias>.devport.localhost:<hubPort>
  const upgradedSockets = new Set<import('node:stream').Duplex>();
  const fakeHub = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, host: req.headers.host, url: req.url }));
  });
  fakeHub.on('upgrade', (req, socket) => {
    upgradedSockets.add(socket);
    socket.once('close', () => upgradedSockets.delete(socket));
    socket.once('end', () => socket.destroy());
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Hi0-Echo-Host: ${req.headers.host ?? ''}\r\n\r\n`,
    );
    socket.on('data', (chunk) => {
      socket.write(`ECHO:${chunk.toString('utf8')}`);
    });
  });
  await new Promise<void>((r) => fakeHub.listen(0, '127.0.0.1', r));
  const hubPort = (fakeHub.address() as { port: number }).port;

  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'none', allowedDomains: [] }),
    browserLoopbackAllow: ({ url, port }) =>
      url.protocol === 'http:' &&
      port === hubPort &&
      /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.devport\.localhost$/i.test(url.hostname),
  });
  const containerListener = await proxy.start();
  const browserListener = await proxy.startBrowserListener();

  try {
    // 1. Named alias HTTP works on browser listener even in offline mode
    const httpNamed = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: browserListener.port,
          method: 'GET',
          path: `http://myapp.devport.localhost:${hubPort}/vite`,
          headers: { Host: `myapp.devport.localhost:${hubPort}` },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(httpNamed.status, 200);
    assert.match(httpNamed.body, /myapp\.devport\.localhost/);

    // 2. Direct HTTP Upgrade: websocket on browser listener relays named alias & numeric port HMR cleanly
    for (const devHost of [`myapp.devport.localhost:${hubPort}`, `5173.devport.localhost:${hubPort}`]) {
      const wsResult = await new Promise<string>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port: browserListener.port });
        let acc = '';
        let sentPayload = false;
        sock.once('connect', () => {
          sock.write(
            `GET http://${devHost}/__vite_hmr HTTP/1.1\r\nHost: ${devHost}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        sock.on('data', (c) => {
          acc += c.toString('utf8');
          if (!sentPayload && acc.includes('101 Switching Protocols')) {
            sentPayload = true;
            sock.write('ping-hmr');
          } else if (acc.includes('ECHO:ping-hmr')) {
            sock.destroy();
            resolve(acc);
          }
        });
        sock.once('error', reject);
      });
      assert.match(wsResult, /101 Switching Protocols/);
      assert.match(wsResult, /ECHO:ping-hmr/);
    }

    // 3. CONNECT tunnel for Chromium ws:// on named alias *.devport.localhost:<hubPort> works on browser listener
    const connectNamed = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: browserListener.port });
      let acc = '';
      let upgraded = false;
      sock.once('connect', () => {
        sock.write(`CONNECT myapp.devport.localhost:${hubPort} HTTP/1.1\r\nHost: myapp.devport.localhost:${hubPort}\r\n\r\n`);
      });
      sock.on('data', (c) => {
        acc += c.toString('utf8');
        if (!upgraded && acc.includes('200 Connection Established')) {
          upgraded = true;
          sock.write(
            `GET /hmr HTTP/1.1\r\nHost: myapp.devport.localhost:${hubPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
          );
        } else if (acc.includes('101 Switching Protocols')) {
          sock.destroy();
          resolve(acc);
        }
      });
      sock.once('error', reject);
    });
    assert.match(connectNamed, /200 Connection Established/);
    assert.match(connectNamed, /101 Switching Protocols/);

    // 4. Container listener MUST STILL 403-block Upgrade and CONNECT to *.devport.localhost!
    const containerUpgrade = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: containerListener.port });
      let acc = '';
      sock.once('connect', () => {
        sock.write(
          `GET http://myapp.devport.localhost:${hubPort}/hmr HTTP/1.1\r\nHost: myapp.devport.localhost:${hubPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        );
      });
      sock.on('data', (c) => (acc += c.toString('utf8')));
      sock.once('close', () => resolve(acc));
      sock.once('error', reject);
    });
    assert.match(containerUpgrade, /^HTTP\/1\.1 403 Forbidden/);

    // 5. Browser listener MUST STILL 403-block Upgrade to 127.0.0.1 (preview/Hub) and non-allowed ports!
    const badUpgrade = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: browserListener.port });
      let acc = '';
      sock.once('connect', () => {
        sock.write(
          `GET http://127.0.0.1:${hubPort}/ws/control HTTP/1.1\r\nHost: 127.0.0.1:${hubPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
        );
      });
      sock.on('data', (c) => (acc += c.toString('utf8')));
      sock.once('close', () => resolve(acc));
      sock.once('error', reject);
    });
    assert.match(badUpgrade, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await proxy.stop();
    for (const sock of upgradedSockets) {
      sock.destroy();
    }
    fakeHub.closeAllConnections?.();
    await new Promise<void>((r) => fakeHub.close(() => r()));
  }
});

async function allocateFreeLoopbackPort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = probe.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  assert.ok(port > 0, 'Expected a free loopback port');
  return port;
}

test('HostEgressProxy.ensureContainerGatewayListener uses preferredPort on loopback when free and falls back when busy', async () => {
  const freePort = await allocateFreeLoopbackPort();
  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    host: '127.0.0.1',
  });
  try {
    const ep = await proxy.ensureContainerGatewayListener('127.0.0.1', { preferredPort: freePort });
    assert.equal(ep.hostGatewayIp, '127.0.0.1');
    assert.equal(ep.port, freePort);
    assert.equal(ep.url, `http://127.0.0.1:${freePort}`);

    // Subsequent start() and ensureContainerGatewayListener() reuse the same bound listener.
    const started = await proxy.start();
    assert.equal(started.port, freePort);
    const epAgain = await proxy.ensureContainerGatewayListener('127.0.0.1', {
      preferredPort: freePort,
    });
    assert.equal(epAgain.port, freePort);
  } finally {
    await proxy.stop();
  }

  // Occupy a loopback port so ensureContainerGatewayListener must fall back to an ephemeral port.
  const blocker = createNetServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', () => resolve());
  });
  const blockerAddr = blocker.address();
  const busyPort = typeof blockerAddr === 'object' && blockerAddr ? blockerAddr.port : 0;
  assert.ok(busyPort > 0);

  const fallbackProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    host: '127.0.0.1',
  });
  try {
    const ep = await fallbackProxy.ensureContainerGatewayListener('127.0.0.1', {
      preferredPort: busyPort,
    });
    assert.equal(ep.hostGatewayIp, '127.0.0.1');
    assert.ok(ep.port > 0);
    assert.notEqual(ep.port, busyPort);
  } finally {
    await fallbackProxy.stop();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

test('HostEgressProxy.start honors preferredPort with busy fallback while keeping explicit port strict', async () => {
  const freePort = await allocateFreeLoopbackPort();
  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    host: '127.0.0.1',
    preferredPort: freePort,
  });
  try {
    const started = await proxy.start();
    assert.equal(started.port, freePort);
    assert.equal(started.url, `http://127.0.0.1:${freePort}`);

    // getContainerGatewayEndpoint and ensureContainerGatewayListener reuse the started listener.
    const fallbackEp = proxy.getContainerGatewayEndpoint();
    assert.equal(fallbackEp?.hostGatewayIp, '127.0.0.1');
    assert.equal(fallbackEp?.port, freePort);

    const gwEp = await proxy.ensureContainerGatewayListener('127.0.0.1', {
      preferredPort: freePort,
    });
    assert.equal(gwEp.port, freePort);
  } finally {
    await proxy.stop();
  }

  const blocker = createNetServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', () => resolve());
  });
  const blockerAddr = blocker.address();
  const busyPort = typeof blockerAddr === 'object' && blockerAddr ? blockerAddr.port : 0;
  assert.ok(busyPort > 0);

  const preferredBusyProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    host: '127.0.0.1',
    preferredPort: busyPort,
  });
  const strictBusyProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    host: '127.0.0.1',
    port: busyPort,
  });
  try {
    const started = await preferredBusyProxy.start();
    assert.ok(started.port > 0);
    assert.notEqual(started.port, busyPort);

    await assert.rejects(
      () => strictBusyProxy.start(),
      (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE',
    );
  } finally {
    await preferredBusyProxy.stop();
    await strictBusyProxy.stop();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

test('HostEgressProxy.ensureContainerGatewayListener on loopback after start() binds preferredPort or falls back to running server', async () => {
  const freePort = await allocateFreeLoopbackPort();
  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    host: '127.0.0.1',
  });
  try {
    const started = await proxy.start();
    assert.ok(started.port > 0);

    // Calling with preferredPort: 0 reuses the running primary server.
    const reuseEp = await proxy.ensureContainerGatewayListener('127.0.0.1', { preferredPort: 0 });
    assert.equal(reuseEp.port, started.port);

    // Calling with a different free preferredPort binds the preferred port and reuses it on repeat calls.
    if (freePort !== started.port) {
      const preferredEp = await proxy.ensureContainerGatewayListener('127.0.0.1', {
        preferredPort: freePort,
      });
      assert.equal(preferredEp.hostGatewayIp, '127.0.0.1');
      assert.equal(preferredEp.port, freePort);

      const preferredEpAgain = await proxy.ensureContainerGatewayListener('127.0.0.1', {
        preferredPort: freePort,
      });
      assert.equal(preferredEpAgain.port, freePort);
    }

    // Calling with a busy preferredPort falls back to the running primary server.
    const blocker = createNetServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => resolve());
    });
    const blockerAddr = blocker.address();
    const busyPort = typeof blockerAddr === 'object' && blockerAddr ? blockerAddr.port : 0;
    try {
      const fallbackEp = await proxy.ensureContainerGatewayListener('127.0.0.1', {
        preferredPort: busyPort,
      });
      assert.equal(fallbackEp.hostGatewayIp, '127.0.0.1');
      assert.equal(fallbackEp.port, started.port);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    // Non-private addresses remain rejected.
    await assert.rejects(
      () => proxy.ensureContainerGatewayListener('0.0.0.0', { preferredPort: freePort }),
      /Refusing to bind container egress proxy on non-private address/,
    );
    await assert.rejects(
      () => proxy.ensureContainerGatewayListener('8.8.8.8', { preferredPort: freePort }),
      /Refusing to bind container egress proxy on non-private address/,
    );
  } finally {
    await proxy.stop();
  }
});

test('network interface snapshot cache reuses one snapshot within TTL, refreshes after expiry, handles errors, and respects detectFakeIpTun override', async () => {
  let now = 10_000;
  let callCount = 0;
  let currentIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
    eth0: [
      {
        address: '93.184.216.34',
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:01',
        internal: false,
        cidr: '93.184.216.34/24',
      },
    ],
  };

  resetNetworkInterfaceSnapshotCacheForTest({
    networkInterfacesImpl: () => {
      callCount += 1;
      return currentIfaces;
    },
    nowImpl: () => now,
  });

  try {
    const proxy = new HostEgressProxy({
      getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    });

    // Burst calls within TTL should share a single networkInterfaces() call
    assert.equal(hasActiveFakeIpTunInterface(), false);
    assert.equal(proxy.getStatus().fakeIpTunDetected, false);
    assert.equal(classifyResolvedAddress('93.184.216.34').allowed, false);
    const guardRes = await resolveAndGuardHost('pub.example.com', {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(guardRes.ok, false);
    assert.equal(callCount, 1);

    // Still within TTL (2999 ms later): cached snapshot is reused
    now += NETWORK_INTERFACE_SNAPSHOT_TTL_MS - 1;
    assert.equal(hasActiveFakeIpTunInterface(), false);
    assert.equal(callCount, 1);

    // After TTL expiry (3000 ms elapsed): snapshot refreshes both Fake-IP TUN and localIps
    currentIfaces = {
      eth0: [
        {
          address: '93.184.216.35',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:01',
          internal: false,
          cidr: '93.184.216.35/24',
        },
      ],
      utun4: [
        {
          address: '198.18.0.1',
          netmask: '255.254.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:02',
          internal: false,
          cidr: '198.18.0.1/15',
        },
      ],
    };
    now += 1;

    assert.equal(hasActiveFakeIpTunInterface(), true);
    assert.equal(proxy.getStatus().fakeIpTunDetected, true);
    assert.equal(classifyResolvedAddress('93.184.216.34').allowed, true);
    assert.equal(classifyResolvedAddress('93.184.216.35').allowed, false);
    assert.equal(callCount, 2);

    // Injected detectFakeIpTun override bypasses cached detector completely
    let overrideCalls = 0;
    const proxyOverride = new HostEgressProxy({
      getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      detectFakeIpTun: () => {
        overrideCalls += 1;
        return false;
      },
    });
    assert.equal(proxyOverride.getStatus().fakeIpTunDetected, false);
    assert.equal(overrideCalls, 1);
    assert.equal(callCount, 2);

    // Restricted environment where networkInterfaces() throws returns empty localIps and false without throwing
    resetNetworkInterfaceSnapshotCacheForTest({
      networkInterfacesImpl: () => {
        throw new Error('EPERM: networkInterfaces restricted');
      },
      nowImpl: () => now,
    });
    assert.equal(hasActiveFakeIpTunInterface(), false);
    assert.equal(classifyResolvedAddress('93.184.216.34').allowed, true);
  } finally {
    resetNetworkInterfaceSnapshotCacheForTest();
  }
});

test('compileAllowedDomains and HostEgressProxy cached allowlist preserve wildcard, apex, trailing-dot, IP-literal rejection, and dynamic/in-place updates', async () => {
  const initialDomains = [
    ' *.GitHub.COM.. ',
    'pypi.org',
    '127.0.0.1',
    '',
    '*.',
    '   ',
    '*.github.com',
  ];
  const compiled = compileAllowedDomains(initialDomains);
  assert.equal(compiled.exactHosts.has('github.com'), true);
  assert.equal(compiled.exactHosts.has('pypi.org'), true);
  assert.deepEqual(compiled.wildcardSuffixes, ['.github.com']);

  // Verify wildcard, apex, trailing-dot, and IP-literal matching through HostEgressProxy.evaluateDestination
  let policy: NetworkEgressPolicy = { mode: 'allowlist', allowedDomains: initialDomains };
  const proxy = new HostEgressProxy({
    getPolicy: () => policy,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const evaluateDestination = (
    proxy as unknown as {
      evaluateDestination: (
        method: 'CONNECT' | 'HTTP',
        rawHost: string,
        port: number,
        source?: 'container' | 'browser',
      ) => Promise<{ ok: boolean; status?: number }>;
    }
  ).evaluateDestination.bind(proxy);

  assert.equal((await evaluateDestination('CONNECT', 'api.github.com', 443)).ok, true);
  assert.equal((await evaluateDestination('CONNECT', 'a.b.github.com', 443)).ok, true);
  assert.equal((await evaluateDestination('CONNECT', 'github.com', 443)).ok, true);
  assert.equal((await evaluateDestination('CONNECT', 'GITHUB.COM.', 443)).ok, true);
  assert.equal((await evaluateDestination('CONNECT', 'evilgithub.com', 443)).ok, false);
  assert.equal((await evaluateDestination('CONNECT', 'PYPI.ORG.', 443)).ok, true);
  assert.equal((await evaluateDestination('CONNECT', 'sub.pypi.org', 443)).ok, false);
  assert.equal((await evaluateDestination('CONNECT', '127.0.0.1', 443)).ok, false);
  assert.equal((await evaluateDestination('CONNECT', '::1', 443)).ok, false);

  // Verify HostEgressProxy recompiles immediately on both in-place mutation and array replacement
  const allowedDomains = ['*.first.example'];
  policy = { mode: 'allowlist', allowedDomains };

  assert.equal((await evaluateDestination('CONNECT', 'api.first.example', 443)).ok, true);
  assert.equal((await evaluateDestination('CONNECT', 'first.example.', 443)).ok, true);
  assert.equal((await evaluateDestination('CONNECT', 'api.second.example', 443)).ok, false);

  // In-place push mutation (same array reference)
  allowedDomains.push('*.second.example');
  assert.equal((await evaluateDestination('CONNECT', 'api.second.example', 443)).ok, true);

  // In-place element replacement (same length and same array reference)
  allowedDomains[0] = 'only.third.example';
  assert.equal((await evaluateDestination('CONNECT', 'api.first.example', 443)).ok, false);
  assert.equal((await evaluateDestination('CONNECT', 'only.third.example', 443)).ok, true);

  // Browser housekeeping host suppressed when not allowlisted, allowed when allowlisted
  const prevViolations = proxy.getViolations().length;
  const suppressed = await evaluateDestination('CONNECT', 'update.googleapis.com', 443, 'browser');
  assert.equal(suppressed.ok, false);
  assert.equal(proxy.getViolations().length, prevViolations);

  policy = { mode: 'allowlist', allowedDomains: ['update.googleapis.com'] };
  const allowedHousekeeping = await evaluateDestination('CONNECT', 'update.googleapis.com', 443, 'browser');
  assert.equal(allowedHousekeeping.ok, true);
});

test('HostEgressProxy.evaluateDestination 1000-call burst with 64 allowlist domains reuses cached snapshot and compiled allowlist', async () => {
  const domains = Array.from({ length: 63 }, (_, i) => `*.domain${i}.example.com`).concat([
    'api.target.example.com',
  ]);
  let ifacesCallCount = 0;
  resetNetworkInterfaceSnapshotCacheForTest({
    networkInterfacesImpl: () => {
      ifacesCallCount += 1;
      return networkInterfaces();
    },
    nowImpl: () => 1_000,
  });

  try {
    const proxy = new HostEgressProxy({
      getPolicy: () => ({ mode: 'allowlist', allowedDomains: domains }),
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const proxyInternals = proxy as unknown as {
      evaluateDestination: (
        method: 'CONNECT' | 'HTTP',
        rawHost: string,
        port: number,
        source?: 'container' | 'browser',
      ) => Promise<{ ok: boolean }>;
      cachedCompiledAllowlist: unknown;
    };
    const evaluateDestination = proxyInternals.evaluateDestination.bind(proxy);

    // Warmup populates the interface snapshot and compiled allowlist caches
    const warmupRes = await evaluateDestination('CONNECT', 'api.target.example.com', 443, 'browser');
    assert.equal(warmupRes.ok, true);
    hasActiveFakeIpTunInterface();
    const compiledAfterWarmup = proxyInternals.cachedCompiledAllowlist;
    assert.ok(compiledAfterWarmup !== null);
    assert.equal(ifacesCallCount, 1);

    for (let i = 0; i < 1000; i += 1) {
      const res = await evaluateDestination('CONNECT', 'api.target.example.com', 443, 'browser');
      assert.equal(res.ok, true);
      hasActiveFakeIpTunInterface();
    }

    // 1000 burst checks must reuse the single cached networkInterfaces() snapshot and compiled allowlist.
    assert.equal(ifacesCallCount, 1);
    assert.strictEqual(proxyInternals.cachedCompiledAllowlist, compiledAfterWarmup);
  } finally {
    resetNetworkInterfaceSnapshotCacheForTest();
  }
});

test('HostEgressProxy fails closed with 403 when policy callback throws or returns malformed policy', async () => {
  const throwingProxy = new HostEgressProxy({
    getPolicy: () => {
      throw new Error('corrupt policy store');
    },
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const started = await throwingProxy.start();
  try {
    const rawResp = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: started.port }, () => {
        sock.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
      });
      let out = '';
      sock.on('data', (chunk) => {
        out += chunk.toString('utf8');
      });
      sock.on('end', () => resolve(out));
      sock.on('error', reject);
    });
    assert.match(rawResp, /^HTTP\/1\.1 403 Forbidden/);
    assert.equal(throwingProxy.getViolations().at(-1)?.reason, 'policy_error');
  } finally {
    await throwingProxy.stop();
  }

  const malformedProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'invalid-mode' as unknown as 'all', allowedDomains: [] }),
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const malformedStarted = await malformedProxy.start();
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: malformedStarted.port,
          method: 'GET',
          path: 'http://example.com/',
          headers: { Host: 'example.com' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
    assert.equal(malformedProxy.getViolations().at(-1)?.reason, 'policy_error');
  } finally {
    await malformedProxy.stop();
  }
});

test('HostEgressProxy rejects duplicate Host headers and CONNECT/HTTP Host mismatches', async () => {
  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const started = await proxy.start();
  try {
    const sendRaw = (payload: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port: started.port }, () => {
          sock.write(payload);
        });
        let out = '';
        sock.on('data', (chunk) => {
          out += chunk.toString('utf8');
        });
        sock.on('end', () => resolve(out));
        sock.on('error', reject);
      });

    // 1. Duplicate Host headers on CONNECT
    const dupConnect = await sendRaw(
      'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nHost: evil.com:443\r\n\r\n',
    );
    assert.match(dupConnect, /^HTTP\/1\.1 400 Bad Request/);

    // 2. Mismatched CONNECT authority vs Host header
    const mismatchConnect = await sendRaw(
      'CONNECT example.com:443 HTTP/1.1\r\nHost: evil.com:443\r\n\r\n',
    );
    assert.match(mismatchConnect, /^HTTP\/1\.1 400 Bad Request/);

    // 3. Mismatched absolute HTTP URI vs Host header
    const mismatchHttp = await sendRaw(
      'GET http://example.com/ HTTP/1.1\r\nHost: evil.com\r\nConnection: close\r\n\r\n',
    );
    assert.match(mismatchHttp, /^HTTP\/1\.1 400 Bad Request/);

    assert.ok(proxy.getViolations().some((v) => v.reason === 'malformed_request'));
  } finally {
    await proxy.stop();
  }
});

test('HostEgressProxy Outbound Network Ledger records allowed & blocked traffic and serves Hub GET/DELETE /api/system/egress/ledger', async () => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const dir = mkdtempSync(join(tmpdir(), 'hi0-egress-ledger-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: dir,
    allowLoopbackEgressForTest: true,
    egressProxyLookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });

  try {
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };
    // Configure allowlist allowing only `allowed.example`
    const prefRes = await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        language: 'en',
        network: { mode: 'allowlist', allowedDomains: ['allowed.example'] },
      }),
    });
    assert.equal(prefRes.status, 200);

    const proxyInfoRes = await fetch(`${hub.url}/api/system/egress/proxy`, { headers: authHeaders });
    const proxyInfo = (await proxyInfoRes.json()) as { proxy: { port: number } };
    const proxyPort = proxyInfo.proxy.port;

    const sendProxiedGet = (targetHost: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: proxyPort,
            method: 'GET',
            path: `http://${targetHost}:${upstreamPort}/ping`,
            headers: { Host: `${targetHost}:${upstreamPort}` },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });

    assert.equal(await sendProxiedGet('allowed.example'), 200);
    assert.equal(await sendProxiedGet('blocked.example'), 403);

    // 1. All entries (newest-first: blocked.example then allowed.example)
    const allRes = await fetch(`${hub.url}/api/system/egress/ledger`, { headers: authHeaders });
    assert.equal(allRes.status, 200);
    const allData = (await allRes.json()) as {
      ok: boolean;
      entries: Array<{ host: string; action: string; reason?: string }>;
      counts: { total: number; allowed: number; blocked: number };
    };
    assert.equal(allData.ok, true);
    assert.equal(allData.counts.allowed, 1);
    assert.equal(allData.counts.blocked, 1);
    assert.equal(allData.counts.total, 2);
    assert.equal(allData.entries[0]?.host, 'blocked.example');
    assert.equal(allData.entries[0]?.action, 'blocked');
    assert.equal(allData.entries[0]?.reason, 'domain_not_allowlisted');
    assert.equal(allData.entries[1]?.host, 'allowed.example');
    assert.equal(allData.entries[1]?.action, 'allowed');

    // 2. Filtered by action=allowed
    const allowedOnlyRes = await fetch(`${hub.url}/api/system/egress/ledger?action=allowed`, {
      headers: authHeaders,
    });
    const allowedOnly = (await allowedOnlyRes.json()) as {
      entries: Array<{ host: string; action: string }>;
    };
    assert.equal(allowedOnly.entries.length, 1);
    assert.equal(allowedOnly.entries[0]?.host, 'allowed.example');

    // 3. DELETE clears ledger cleanly
    const delRes = await fetch(`${hub.url}/api/system/egress/ledger`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);

    const afterClearRes = await fetch(`${hub.url}/api/system/egress/ledger`, { headers: authHeaders });
    const afterClear = (await afterClearRes.json()) as {
      entries: unknown[];
      counts: { total: number; allowed: number; blocked: number };
    };
    assert.equal(afterClear.entries.length, 0);
    assert.equal(afterClear.counts.total, 0);
  } finally {
    await hub.close();
    await new Promise<void>((r) => upstream.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(predicate(), `Condition not met within ${timeoutMs}ms`);
}

test('HostEgressProxy returns 504 Gateway Timeout, destroys clientSocket, and empties activeSockets on CONNECT and upgrade dial timeouts', async () => {
  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    allowLoopbackForTest: true,
    connectTimeoutMs: 60,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
    browserLoopbackAllow: () => true,
    // Return an unconnected Socket that never emits 'connect' so connectTimeoutMs fires deterministically
    connectImpl: () => new Socket(),
  });
  const activeSockets = (proxy as unknown as { activeSockets: Set<import('node:stream').Duplex> }).activeSockets;
  const containerListener = await proxy.start();
  const browserListener = await proxy.startBrowserListener();

  try {
    // 1. CONNECT dial timeout -> 504 Gateway Timeout + clientSocket closed + activeSockets empty
    const connectResp = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: containerListener.port });
      let out = '';
      sock.once('connect', () => {
        sock.write('CONNECT slow.example.com:443 HTTP/1.1\r\nHost: slow.example.com:443\r\n\r\n');
      });
      sock.on('data', (chunk) => {
        out += chunk.toString('utf8');
      });
      sock.once('close', () => resolve(out));
      sock.once('error', (err) => {
        if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') {
          resolve(out);
        } else {
          reject(err);
        }
      });
    });
    assert.match(connectResp, /^HTTP\/1\.1 504 Gateway Timeout/);
    await waitForCondition(() => activeSockets.size === 0);
    assert.equal(activeSockets.size, 0);

    // 2. WebSocket upgrade dial timeout -> 504 Gateway Timeout + clientSocket closed + activeSockets empty
    const upgradeResp = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: browserListener.port });
      let out = '';
      sock.once('connect', () => {
        sock.write(
          'GET http://myapp.devport.localhost:5173/hmr HTTP/1.1\r\nHost: myapp.devport.localhost:5173\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
        );
      });
      sock.on('data', (chunk) => {
        out += chunk.toString('utf8');
      });
      sock.once('close', () => resolve(out));
      sock.once('error', (err) => {
        if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') {
          resolve(out);
        } else {
          reject(err);
        }
      });
    });
    assert.match(upgradeResp, /^HTTP\/1\.1 504 Gateway Timeout/);
    await waitForCondition(() => activeSockets.size === 0);
    assert.equal(activeSockets.size, 0);
  } finally {
    await proxy.stop();
  }
});

test('HostEgressProxy enforces symmetric close teardown when upstream.destroy() is called without an error', async () => {
  const upstreamServer = createNetServer((sock) => {
    sock.on('error', () => {});
  });
  await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
  const upPort = (upstreamServer.address() as { port: number }).port;

  let capturedUpstream: Socket | null = null;
  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    allowLoopbackForTest: true,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
    connectImpl: (opts) => {
      const sock = netConnect(opts);
      capturedUpstream = sock;
      return sock;
    },
  });
  const activeSockets = (proxy as unknown as { activeSockets: Set<import('node:stream').Duplex> }).activeSockets;
  const { port: proxyPort } = await proxy.start();

  try {
    let clientClosed = false;
    await new Promise<void>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: proxyPort });
      let buf = '';
      let destroyedUpstream = false;
      sock.once('connect', () => {
        sock.write(`CONNECT peer-close.example:${upPort} HTTP/1.1\r\nHost: peer-close.example:${upPort}\r\n\r\n`);
      });
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!destroyedUpstream && buf.includes('200 Connection Established')) {
          destroyedUpstream = true;
          assert.ok(capturedUpstream);
          // Errorless destroy on upstream must close clientSocket and clear activeSockets
          capturedUpstream.destroy();
        }
      });
      sock.once('close', () => {
        clientClosed = true;
        resolve();
      });
      sock.once('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
    });

    assert.equal(clientClosed, true);
    await waitForCondition(() => activeSockets.size === 0);
    assert.equal(activeSockets.size, 0);
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstreamServer.close(() => r()));
  }
});

test('HostEgressProxy closes idle established tunnels after tunnelIdleTimeoutMs and empties activeSockets', async () => {
  const upstreamSockets = new Set<Socket>();
  const upstreamServer = createNetServer((sock) => {
    upstreamSockets.add(sock);
    sock.once('close', () => upstreamSockets.delete(sock));
    sock.on('error', () => {});
  });
  await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
  const upPort = (upstreamServer.address() as { port: number }).port;

  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    allowLoopbackForTest: true,
    tunnelIdleTimeoutMs: 80,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  const activeSockets = (proxy as unknown as { activeSockets: Set<import('node:stream').Duplex> }).activeSockets;
  const { port: proxyPort } = await proxy.start();

  try {
    const startedAt = Date.now();
    const closedAfterMs = await new Promise<number>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: proxyPort });
      let buf = '';
      sock.once('connect', () => {
        sock.write(`CONNECT idle.example:${upPort} HTTP/1.1\r\nHost: idle.example:${upPort}\r\n\r\n`);
      });
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        // Once established, stay silent so tunnelIdleTimeoutMs expires
      });
      sock.once('close', () => {
        assert.match(buf, /200 Connection Established/);
        resolve(Date.now() - startedAt);
      });
      sock.once('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
    });

    assert.ok(closedAfterMs >= 50, `Expected idle tunnel to remain open briefly, closed in ${closedAfterMs}ms`);
    assert.ok(closedAfterMs < 1_500, `Expected idle tunnel to close promptly, took ${closedAfterMs}ms`);
    await waitForCondition(() => activeSockets.size === 0);
    assert.equal(activeSockets.size, 0);
  } finally {
    await proxy.stop();
    for (const sock of upstreamSockets) sock.destroy();
    await new Promise<void>((r) => upstreamServer.close(() => r()));
  }
});

test('HostEgressProxy and resolveAndGuardHost bound DNS lookup timeouts, coalesce duplicate hosts, and enforce concurrency/queue limits', async () => {
  // 1. Hung lookupImpl times out with 502 and dns_lookup_failed
  const releaseHungLookups: Array<() => void> = [];
  const hungProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    dnsTimeoutMs: 60,
    lookupImpl: () =>
      new Promise<Array<{ address: string; family: number }>>((resolve) => {
        releaseHungLookups.push(() => resolve([{ address: '93.184.216.34', family: 4 }]));
      }),
  });
  const hungStarted = await hungProxy.start();
  try {
    const resStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: hungStarted.port,
          method: 'GET',
          path: 'http://hung-dns.example/test',
          headers: { Host: 'hung-dns.example' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(resStatus, 502);
    assert.equal(hungProxy.getViolations().at(-1)?.reason, 'dns_lookup_failed');
  } finally {
    for (const release of releaseHungLookups) {
      release();
    }
    await hungProxy.stop();
  }

  // 2. Single-flight deduplication for the same host + concurrency semaphore cap across distinct hosts
  let inFlight = 0;
  let maxObservedInFlight = 0;
  const callsByHost = new Map<string, number>();
  const resolversByHost = new Map<string, () => void>();

  const controlledLookup = (host: string) => {
    callsByHost.set(host, (callsByHost.get(host) ?? 0) + 1);
    inFlight += 1;
    maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
    return new Promise<Array<{ address: string; family: number }>>((resolve) => {
      resolversByHost.set(host, () => {
        inFlight -= 1;
        resolve([{ address: '93.184.216.34', family: 4 }]);
      });
    });
  };

  // Fire 4 concurrent lookups for the SAME host -> must coalesce into 1 lookup call
  const sameHostPromises = [
    resolveAndGuardHost('coalesce.example', {
      lookupImpl: controlledLookup,
      dnsTimeoutMs: 2_000,
      dnsMaxConcurrency: 2,
      dnsMaxQueueSize: 1,
    }),
    resolveAndGuardHost('COALESCE.EXAMPLE.', {
      lookupImpl: controlledLookup,
      dnsTimeoutMs: 2_000,
      dnsMaxConcurrency: 2,
      dnsMaxQueueSize: 1,
    }),
    resolveAndGuardHost('coalesce.example', {
      lookupImpl: controlledLookup,
      dnsTimeoutMs: 2_000,
      dnsMaxConcurrency: 2,
      dnsMaxQueueSize: 1,
    }),
    resolveAndGuardHost('coalesce.example', {
      lookupImpl: controlledLookup,
      dnsTimeoutMs: 2_000,
      dnsMaxConcurrency: 2,
      dnsMaxQueueSize: 1,
    }),
  ];

  // Fire 3 more distinct hosts while coalesce.example occupies slot 1:
  // - distinct-1.example occupies slot 2 (maxConcurrency = 2)
  // - distinct-2.example enters waitQueue (maxQueueSize = 1)
  // - distinct-3.example overflows waitQueue -> fails fast with dns_lookup_failed
  const distinct1 = resolveAndGuardHost('distinct-1.example', {
    lookupImpl: controlledLookup,
    dnsTimeoutMs: 2_000,
    dnsMaxConcurrency: 2,
    dnsMaxQueueSize: 1,
  });
  const distinct2 = resolveAndGuardHost('distinct-2.example', {
    lookupImpl: controlledLookup,
    dnsTimeoutMs: 2_000,
    dnsMaxConcurrency: 2,
    dnsMaxQueueSize: 1,
  });
  const distinct3 = resolveAndGuardHost('distinct-3.example', {
    lookupImpl: controlledLookup,
    dnsTimeoutMs: 2_000,
    dnsMaxConcurrency: 2,
    dnsMaxQueueSize: 1,
  });

  const overflowResult = await distinct3;
  assert.equal(overflowResult.ok, false);
  if (!overflowResult.ok) {
    assert.equal(overflowResult.reason, 'dns_lookup_failed');
  }
  assert.equal(callsByHost.get('coalesce.example'), 1);
  assert.equal(maxObservedInFlight, 2);
  assert.equal(callsByHost.has('distinct-2.example'), false);

  // Release slot 1 -> distinct-2.example should now run while still respecting maxConcurrency=2
  resolversByHost.get('coalesce.example')?.();
  const sameResults = await Promise.all(sameHostPromises);
  for (const r of sameResults) {
    assert.equal(r.ok, true);
  }
  await waitForCondition(() => resolversByHost.has('distinct-2.example'));
  assert.equal(maxObservedInFlight, 2);

  resolversByHost.get('distinct-1.example')?.();
  resolversByHost.get('distinct-2.example')?.();
  assert.equal((await distinct1).ok, true);
  assert.equal((await distinct2).ok, true);
});

test('HostEgressProxy isolates throwing browserLoopbackAllow, browserLoopbackRewrite, and onViolation callbacks without unhandled rejections', async () => {
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'none', allowedDomains: [] }),
    browserLoopbackAllow: () => {
      throw new Error('boom in browserLoopbackAllow');
    },
    browserLoopbackRewrite: () => {
      throw new Error('boom in browserLoopbackRewrite');
    },
    onViolation: () => {
      throw new Error('boom in onViolation');
    },
  });
  const browserListener = await proxy.startBrowserListener();

  try {
    // 1. Throwing browserLoopbackAllow on HTTP preview loopback -> fails closed with 403
    const httpAllowStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: browserListener.port,
          method: 'GET',
          path: 'http://127.0.0.1:41234/preview',
          headers: { Host: '127.0.0.1:41234' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(httpAllowStatus, 403);

    // 2. Throwing browserLoopbackRewrite on OAuth localhost callback -> fails closed with 403
    const httpRewriteStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: browserListener.port,
          method: 'GET',
          path: 'http://localhost:5173/oauth/callback',
          headers: { Host: 'localhost:5173' },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(httpRewriteStatus, 403);

    // 3. Throwing browserLoopbackAllow on WebSocket upgrade -> fails closed with 403
    const wsUpgradeResp = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port: browserListener.port });
      let out = '';
      sock.once('connect', () => {
        sock.write(
          'GET http://myapp.devport.localhost:5173/hmr HTTP/1.1\r\nHost: myapp.devport.localhost:5173\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
        );
      });
      sock.on('data', (c) => (out += c.toString('utf8')));
      sock.once('close', () => resolve(out));
      sock.once('error', reject);
    });
    assert.match(wsUpgradeResp, /^HTTP\/1\.1 403 Forbidden/);

    // 4. Throwing onViolation still records violations and never rejects
    assert.ok(proxy.getViolations().length >= 2);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandledRejections.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    await proxy.stop();
  }
});

test('HostEgressProxy destroys client response stream on mid-stream upstream error or timeout after headersSent', async () => {
  const stalledUpstream = createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Transfer-Encoding': 'chunked',
    });
    res.write('partial-chunk-before-timeout');
    // Intentionally never end the response so httpUpstreamTimeoutMs triggers after headersSent
  });
  await new Promise<void>((r) => stalledUpstream.listen(0, '127.0.0.1', r));
  const upPort = (stalledUpstream.address() as { port: number }).port;

  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    allowLoopbackForTest: true,
    httpUpstreamTimeoutMs: 80,
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  const { port: proxyPort } = await proxy.start();

  try {
    const result = await new Promise<{
      status: number;
      body: string;
      complete: boolean;
      abortedOrErrored: boolean;
    }>((resolve) => {
      let status = 0;
      let body = '';
      let complete = false;
      let abortedOrErrored = false;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve({ status, body, complete, abortedOrErrored });
      };
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'GET',
          path: `http://stream-timeout.example:${upPort}/stream`,
          headers: { Host: `stream-timeout.example:${upPort}` },
        },
        (res) => {
          status = res.statusCode ?? 0;
          res.on('data', (chunk) => {
            body += chunk.toString('utf8');
          });
          res.on('aborted', () => {
            abortedOrErrored = true;
          });
          res.on('error', () => {
            abortedOrErrored = true;
            finish();
          });
          res.on('end', () => {
            complete = res.complete;
          });
          res.on('close', () => {
            complete = res.complete;
            finish();
          });
        },
      );
      req.on('error', () => {
        abortedOrErrored = true;
        finish();
      });
      req.end();
    });

    assert.equal(result.status, 200);
    assert.equal(result.body, 'partial-chunk-before-timeout');
    assert.equal(result.complete, false, 'Expected client response to be truncated/destroyed, not cleanly ended');
    assert.equal(result.abortedOrErrored, true);
  } finally {
    await proxy.stop();
    stalledUpstream.closeAllConnections?.();
    await new Promise<void>((r) => stalledUpstream.close(() => r()));
  }
});
