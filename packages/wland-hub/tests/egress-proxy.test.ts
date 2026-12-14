import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  classifyResolvedAddress,
  HostEgressProxy,
  matchesAllowedDomain,
  resolveAndGuardHost,
  sanitizeViolationText,
} from '../src/egress-proxy.js';
import {
  HI0_EGRESS_FIREWALL_APPLY_PY,
  type NetworkEgressPolicy,
} from '../src/network-egress.js';
import { createHubServer } from '../src/server.js';

test('matchesAllowedDomain supports true wildcards and rejects IP literals', () => {
  assert.equal(matchesAllowedDomain('api.github.com', ['*.github.com']), true);
  assert.equal(matchesAllowedDomain('a.b.github.com', ['*.github.com']), true);
  assert.equal(matchesAllowedDomain('github.com', ['*.github.com']), true);
  assert.equal(matchesAllowedDomain('evilgithub.com', ['*.github.com']), false);
  assert.equal(matchesAllowedDomain('127.0.0.1', ['*.github.com', '127.0.0.1']), false);
  assert.equal(matchesAllowedDomain('PYPI.ORG.', ['pypi.org']), true);
});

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

test('P0-6 & P0-7: HI0_EGRESS_FIREWALL_APPLY_PY syncs all blocked IPv4/IPv6 CIDRs and HostEgressProxy aborts upstream on client disconnect', async () => {
  for (const cidr of [
    '198.18.0.0/15',
    '168.63.129.16/32',
    '192.0.0.0/24',
    '::ffff:0:0/96',
    '64:ff9b::/96',
    '2002::/16',
  ]) {
    assert.ok(
      HI0_EGRESS_FIREWALL_APPLY_PY.includes(`"${cidr}"`),
      `Expected HI0_EGRESS_FIREWALL_APPLY_PY to block CIDR ${cidr}`,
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
