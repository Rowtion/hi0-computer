import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect, createServer as createNetServer, Socket } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import test from 'node:test';
import {
  DEFAULT_DNS_MAX_CONCURRENCY,
  DEFAULT_DNS_MAX_QUEUE_SIZE,
  MAX_DNS_CONCURRENCY,
} from '../src/egress-dns-resolver.js';
import {
  BoundedDnsResolver,
  DEFAULT_DNS_CACHE_MAX_ENTRIES,
  DEFAULT_DNS_CACHE_TTL_MS,
  HostEgressProxy,
  resetDefaultDnsCacheForTest,
  resetNetworkInterfaceSnapshotCacheForTest,
  resolveAndGuardHost,
} from '../src/egress-proxy.js';

async function allocateClosedLoopbackPort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = probe.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  assert.ok(port > 0);
  return port;
}

test('positive DNS cache reuses one lookup across 20 sequential calls within TTL and re-resolves after expiry', async () => {
  assert.equal(DEFAULT_DNS_CACHE_TTL_MS, 15_000);
  assert.equal(DEFAULT_DNS_CACHE_MAX_ENTRIES, 512);
  assert.equal(DEFAULT_DNS_MAX_CONCURRENCY, 2);
  assert.equal(MAX_DNS_CONCURRENCY, 3);
  assert.equal(DEFAULT_DNS_MAX_QUEUE_SIZE, 64);

  let now = 100_000;
  let lookupCalls = 0;
  let currentIp = '93.184.216.34';

  const resolver = new BoundedDnsResolver({
    nowImpl: () => now,
  });
  const lookupImpl = async () => {
    lookupCalls += 1;
    return [{ address: currentIp, family: 4 }];
  };

  // 20 sequential calls (including uppercase / trailing-dot canonical variants) -> 1 lookup
  for (let i = 0; i < 20; i += 1) {
    const rawHost = i % 2 === 0 ? 'api.github.com' : 'API.GITHUB.COM.';
    const res = await resolveAndGuardHost(rawHost, {
      lookupImpl,
      dnsResolver: resolver,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.canonicalHost, 'api.github.com');
      assert.equal(res.resolvedIp, '93.184.216.34');
      assert.equal(res.family, 4);
    }
  }
  assert.equal(lookupCalls, 1);
  assert.equal(resolver.getCacheSize(), 1);

  // Still cached at TTL - 1ms
  now += DEFAULT_DNS_CACHE_TTL_MS - 1;
  const stillCached = await resolveAndGuardHost('api.github.com', {
    lookupImpl,
    dnsResolver: resolver,
  });
  assert.equal(stillCached.ok, true);
  assert.equal(lookupCalls, 1);

  // Expired at TTL ms -> purged on read and re-resolved
  currentIp = '93.184.216.35';
  now += 1;
  const refreshed = await resolveAndGuardHost('api.github.com', {
    lookupImpl,
    dnsResolver: resolver,
  });
  assert.equal(refreshed.ok, true);
  if (refreshed.ok) {
    assert.equal(refreshed.resolvedIp, '93.184.216.35');
  }
  assert.equal(lookupCalls, 2);
});

test('warmed host resolves from positive cache without waiting when two 150ms slow lookups occupy both semaphore slots', async () => {
  const resolver = new BoundedDnsResolver({ maxConcurrency: 2 });
  let slowLookupsFinished = 0;
  let warmedLookupCalls = 0;

  const lookupImpl = async (host: string) => {
    if (host === 'warmed.example.com') {
      warmedLookupCalls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    }
    await new Promise((r) => setTimeout(r, 150));
    slowLookupsFinished += 1;
    return [{ address: '93.184.216.35', family: 4 }];
  };

  // Warm the host first
  const warmRes = await resolveAndGuardHost('warmed.example.com', {
    lookupImpl,
    dnsResolver: resolver,
  });
  assert.equal(warmRes.ok, true);
  assert.equal(warmedLookupCalls, 1);

  // Occupy both concurrency slots with two 150ms slow uncached lookups
  const slow1 = resolveAndGuardHost('slow-1.example.com', {
    lookupImpl,
    dnsResolver: resolver,
  });
  const slow2 = resolveAndGuardHost('slow-2.example.com', {
    lookupImpl,
    dnsResolver: resolver,
  });

  // Immediately resolve the warmed host -> must bypass semaphore and complete without waiting
  const startedAt = Date.now();
  const cachedRes = await resolveAndGuardHost('warmed.example.com', {
    lookupImpl,
    dnsResolver: resolver,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(cachedRes.ok, true);
  assert.equal(warmedLookupCalls, 1);
  assert.equal(slowLookupsFinished, 0, 'Warmed host must resolve before either slow lookup completes');
  assert.ok(elapsedMs < 100, `Expected immediate cache hit, took ${elapsedMs}ms`);

  const [r1, r2] = await Promise.all([slow1, slow2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(slowLookupsFinished, 2);
});

test('negative DNS errors, timeouts, empty lists, blocked hostnames, and denied IPs are never cached', async () => {
  const resolver = new BoundedDnsResolver({ timeoutMs: 50 });

  // 1. DNS error is not cached -> subsequent retry succeeds
  let errorAttempt = 0;
  const flakyLookup = async () => {
    errorAttempt += 1;
    if (errorAttempt === 1) {
      throw new Error('ENOTFOUND transient.example.com');
    }
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const errRes = await resolveAndGuardHost('transient.example.com', {
    lookupImpl: flakyLookup,
    dnsResolver: resolver,
  });
  assert.equal(errRes.ok, false);
  assert.equal(resolver.getCacheSize(), 0);
  const retryRes = await resolveAndGuardHost('transient.example.com', {
    lookupImpl: flakyLookup,
    dnsResolver: resolver,
  });
  assert.equal(retryRes.ok, true);
  assert.equal(errorAttempt, 2);

  // 2. Timeout is not cached
  resolver.clearCache();
  let timeoutAttempt = 0;
  const timeoutLookup = async () => {
    timeoutAttempt += 1;
    if (timeoutAttempt === 1) {
      await new Promise((r) => setTimeout(r, 120));
    }
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const timedOut = await resolveAndGuardHost('timeout.example.com', {
    lookupImpl: timeoutLookup,
    dnsTimeoutMs: 40,
    dnsResolver: resolver,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(resolver.getCacheSize(), 0);

  // 3. Empty answer list is not cached
  const emptyRes = await resolveAndGuardHost('empty.example.com', {
    lookupImpl: async () => [],
    dnsResolver: resolver,
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(resolver.getCacheSize(), 0);

  // 4. Blocked local / rebind hostnames are rejected ahead of cache
  let blockedLookupCalls = 0;
  for (const blockedHost of ['metadata.google.internal', '127.0.0.1.nip.io', 'localhost']) {
    const blockedRes = await resolveAndGuardHost(blockedHost, {
      lookupImpl: async () => {
        blockedLookupCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
      dnsResolver: resolver,
    });
    assert.equal(blockedRes.ok, false);
  }
  assert.equal(blockedLookupCalls, 0);
  assert.equal(resolver.getCacheSize(), 0);

  // 5. Denied IPs (private, loopback, metadata, mixed public+private) are never cached
  const deniedPayloads: Array<Array<{ address: string; family: number }>> = [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '10.0.0.5', family: 4 }],
    [{ address: '169.254.169.254', family: 4 }],
    [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ],
  ];
  for (let i = 0; i < deniedPayloads.length; i += 1) {
    const deniedRes = await resolveAndGuardHost(`denied-${i}.example.com`, {
      lookupImpl: async () => deniedPayloads[i]!,
      dnsResolver: resolver,
    });
    assert.equal(deniedRes.ok, false);
    if (!deniedRes.ok) {
      assert.equal(deniedRes.reason, 'resolved_address_denied');
    }
  }
  assert.equal(resolver.getCacheSize(), 0);
});

test('cache hit re-validates live host interface IPs and Fake-IP TUN state, failing closed and evicting stale entries', async () => {
  let now = 50_000;
  let currentIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {};
  resetNetworkInterfaceSnapshotCacheForTest({
    networkInterfacesImpl: () => currentIfaces,
    nowImpl: () => now,
  });

  try {
    // 1. Host interface IP change after caching -> fails closed and evicts cached entry
    const ifaceResolver = new BoundedDnsResolver({ nowImpl: () => now });
    let ifaceLookupCalls = 0;
    let currentHostIp = '93.184.216.34';
    const ifaceLookup = async () => {
      ifaceLookupCalls += 1;
      return [{ address: currentHostIp, family: 4 }];
    };

    const warmOk = await resolveAndGuardHost('iface-shift.example.com', {
      lookupImpl: ifaceLookup,
      dnsResolver: ifaceResolver,
    });
    assert.equal(warmOk.ok, true);
    assert.equal(ifaceLookupCalls, 1);
    assert.equal(ifaceResolver.getCacheSize(), 1);

    // Simulate 93.184.216.34 becoming a local host interface IP
    currentIfaces = {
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
      networkInterfacesImpl: () => currentIfaces,
      nowImpl: () => now,
    });

    const deniedAfterShift = await resolveAndGuardHost('iface-shift.example.com', {
      lookupImpl: ifaceLookup,
      dnsResolver: ifaceResolver,
    });
    assert.equal(deniedAfterShift.ok, false);
    if (!deniedAfterShift.ok) {
      assert.equal(deniedAfterShift.reason, 'resolved_address_denied');
    }
    // Re-validation happened on cache hit (no extra lookup yet) and evicted the stale entry
    assert.equal(ifaceLookupCalls, 1);
    assert.equal(ifaceResolver.getCacheSize(), 0);

    // Next lookup re-resolves fresh records from DNS
    currentHostIp = '93.184.216.99';
    const freshAfterEvict = await resolveAndGuardHost('iface-shift.example.com', {
      lookupImpl: ifaceLookup,
      dnsResolver: ifaceResolver,
    });
    assert.equal(freshAfterEvict.ok, true);
    if (freshAfterEvict.ok) {
      assert.equal(freshAfterEvict.resolvedIp, '93.184.216.99');
    }
    assert.equal(ifaceLookupCalls, 2);

    // 2. Fake-IP TUN turns off after caching -> fails closed and evicts cached entry
    const tunResolver = new BoundedDnsResolver({ nowImpl: () => now });
    let tunLookupCalls = 0;
    let currentTunIp = '198.18.0.42';
    const tunLookup = async () => {
      tunLookupCalls += 1;
      return [{ address: currentTunIp, family: 4 }];
    };

    const warmTun = await resolveAndGuardHost('tun-shift.example.com', {
      allowFakeIpTun: true,
      lookupImpl: tunLookup,
      dnsResolver: tunResolver,
    });
    assert.equal(warmTun.ok, true);
    assert.equal(tunLookupCalls, 1);
    assert.equal(tunResolver.getCacheSize(), 1);

    // Fake-IP TUN turns off -> cached 198.18.0.42 must be rejected and evicted
    const deniedTunOff = await resolveAndGuardHost('tun-shift.example.com', {
      allowFakeIpTun: false,
      lookupImpl: tunLookup,
      dnsResolver: tunResolver,
    });
    assert.equal(deniedTunOff.ok, false);
    if (!deniedTunOff.ok) {
      assert.equal(deniedTunOff.reason, 'resolved_address_denied');
    }
    assert.equal(tunLookupCalls, 1);
    assert.equal(tunResolver.getCacheSize(), 0);

    // Subsequent lookup re-resolves real public IP
    currentTunIp = '93.184.216.50';
    const freshPublic = await resolveAndGuardHost('tun-shift.example.com', {
      allowFakeIpTun: false,
      lookupImpl: tunLookup,
      dnsResolver: tunResolver,
    });
    assert.equal(freshPublic.ok, true);
    if (freshPublic.ok) {
      assert.equal(freshPublic.resolvedIp, '93.184.216.50');
    }
    assert.equal(tunLookupCalls, 2);
  } finally {
    resetNetworkInterfaceSnapshotCacheForTest();
  }
});

test('positive DNS cache enforces dnsCacheMaxEntries via LRU eviction and purges expired entries on read', async () => {
  let now = 10_000;
  const resolver = new BoundedDnsResolver({
    dnsCacheMaxEntries: 3,
    dnsCacheTtlMs: 5_000,
    nowImpl: () => now,
  });
  const callsByHost = new Map<string, number>();
  const lookupImpl = async (host: string) => {
    callsByHost.set(host, (callsByHost.get(host) ?? 0) + 1);
    return [{ address: '93.184.216.34', family: 4 }];
  };

  for (const host of ['h1.example', 'h2.example', 'h3.example']) {
    const res = await resolveAndGuardHost(host, { lookupImpl, dnsResolver: resolver });
    assert.equal(res.ok, true);
  }
  assert.equal(resolver.getCacheSize(), 3);

  // Touch h1.example to make h2.example the least recently used entry
  const touchH1 = await resolveAndGuardHost('h1.example', { lookupImpl, dnsResolver: resolver });
  assert.equal(touchH1.ok, true);
  assert.equal(callsByHost.get('h1.example'), 1);

  // Insert h4.example -> must evict h2.example and stay at capacity 3
  const insertH4 = await resolveAndGuardHost('h4.example', { lookupImpl, dnsResolver: resolver });
  assert.equal(insertH4.ok, true);
  assert.equal(resolver.getCacheSize(), 3);

  // h1, h3, h4 remain cached; h2 must re-resolve
  await resolveAndGuardHost('h1.example', { lookupImpl, dnsResolver: resolver });
  await resolveAndGuardHost('h3.example', { lookupImpl, dnsResolver: resolver });
  await resolveAndGuardHost('h4.example', { lookupImpl, dnsResolver: resolver });
  assert.equal(callsByHost.get('h1.example'), 1);
  assert.equal(callsByHost.get('h3.example'), 1);
  assert.equal(callsByHost.get('h4.example'), 1);

  await resolveAndGuardHost('h2.example', { lookupImpl, dnsResolver: resolver });
  assert.equal(callsByHost.get('h2.example'), 2);
  assert.equal(resolver.getCacheSize(), 3);

  // Advance past TTL and verify expired entry is purged on read
  now += 5_000;
  assert.equal(resolver.getCached('h2.example'), null);
  assert.equal(resolver.getCacheSize(), 2);
});

test('dnsCacheTtlMs: 0 disables caching for both resolveAndGuardHost and HostEgressProxy', async () => {
  let directCalls = 0;
  const directLookup = async () => {
    directCalls += 1;
    return [{ address: '93.184.216.34', family: 4 }];
  };
  for (let i = 0; i < 5; i += 1) {
    const res = await resolveAndGuardHost('uncached.example.com', {
      lookupImpl: directLookup,
      dnsCacheTtlMs: 0,
    });
    assert.equal(res.ok, true);
  }
  assert.equal(directCalls, 5);

  // HostEgressProxy with dnsCacheTtlMs: 0 invokes lookupImpl on every request
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as { port: number }).port;

  let proxyLookupCalls = 0;
  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    allowLoopbackForTest: true,
    dnsCacheTtlMs: 0,
    lookupImpl: async () => {
      proxyLookupCalls += 1;
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });
  const { port: proxyPort } = await proxy.start();

  try {
    for (let i = 0; i < 3; i += 1) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: proxyPort,
            method: 'GET',
            path: `http://nocache.example:${upPort}/ping`,
            headers: { Host: `nocache.example:${upPort}` },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 200);
    }
    assert.equal(proxyLookupCalls, 3);
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test('HostEgressProxy evicts cached DNS entry when upstream TCP connection fails on CONNECT or HTTP', async () => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('fresh-ok');
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = (upstream.address() as { port: number }).port;
  const closedPort = await allocateClosedLoopbackPort();

  let connectLookupCalls = 0;
  let httpLookupCalls = 0;
  let failNextConnect = false;
  const dialedIps: string[] = [];

  const proxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    allowLoopbackForTest: true,
    lookupImpl: async (host) => {
      if (host === 'connect-evict.example') {
        connectLookupCalls += 1;
        return [{ address: connectLookupCalls === 1 ? '93.184.216.10' : '93.184.216.20', family: 4 }];
      }
      if (host === 'http-evict.example') {
        httpLookupCalls += 1;
        return [{ address: '127.0.0.1', family: 4 }];
      }
      return [{ address: '127.0.0.1', family: 4 }];
    },
    connectImpl: (opts) => {
      dialedIps.push(opts.host);
      if (failNextConnect) {
        failNextConnect = false;
        const sock = new Socket();
        queueMicrotask(() => {
          sock.destroy(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        });
        return sock;
      }
      return netConnect({ host: '127.0.0.1', port: upPort, family: 4 });
    },
  });
  const { port: proxyPort } = await proxy.start();

  try {
    const sendConnect = (host: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = netConnect({ host: '127.0.0.1', port: proxyPort });
        let out = '';
        sock.once('connect', () => {
          sock.write(`CONNECT ${host}:${upPort} HTTP/1.1\r\nHost: ${host}:${upPort}\r\n\r\n`);
        });
        sock.on('data', (chunk) => {
          out += chunk.toString('utf8');
          if (out.includes('200 Connection Established')) {
            sock.destroy();
          }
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

    // 1. CONNECT warm -> cache hit -> connect failure evicts -> next CONNECT re-resolves
    assert.match(await sendConnect('connect-evict.example'), /200 Connection Established/);
    assert.equal(connectLookupCalls, 1);

    failNextConnect = true;
    assert.match(await sendConnect('connect-evict.example'), /^HTTP\/1\.1 502 Bad Gateway/);
    assert.equal(connectLookupCalls, 1, 'Failed attempt used cached IP before evicting');

    assert.match(await sendConnect('connect-evict.example'), /200 Connection Established/);
    assert.equal(connectLookupCalls, 2, 'Next request after connect failure must re-resolve');
    assert.deepEqual(dialedIps, ['93.184.216.10', '93.184.216.10', '93.184.216.20']);

    // 2. HTTP warm -> cache hit -> upstream connect failure (closedPort) evicts -> next HTTP re-resolves
    const sendHttp = (targetPort: number) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: proxyPort,
            method: 'GET',
            path: `http://http-evict.example:${targetPort}/ping`,
            headers: { Host: `http-evict.example:${targetPort}` },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });

    assert.equal(await sendHttp(upPort), 200);
    assert.equal(httpLookupCalls, 1);
    assert.equal(await sendHttp(upPort), 200);
    assert.equal(httpLookupCalls, 1);

    // Upstream TCP failure to closedPort returns 502 and evicts http-evict.example from cache
    assert.equal(await sendHttp(closedPort), 502);
    assert.equal(httpLookupCalls, 1);

    // Next HTTP request re-resolves fresh DNS record
    assert.equal(await sendHttp(upPort), 200);
    assert.equal(httpLookupCalls, 2);
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test('production HostEgressProxy without custom DNS options shares defaultOsDnsResolver with positive cache', () => {
  resetDefaultDnsCacheForTest();
  const proxyA = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
  });
  const proxyB = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
  });
  const resolverA = (proxyA as unknown as { dnsResolver: BoundedDnsResolver }).dnsResolver;
  const resolverB = (proxyB as unknown as { dnsResolver: BoundedDnsResolver }).dnsResolver;
  assert.strictEqual(resolverA, resolverB);

  resolverA.setCached('shared.example.com', [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(resolverB.getCacheSize(), 1);
  resetDefaultDnsCacheForTest();
  assert.equal(resolverB.getCacheSize(), 0);
});
