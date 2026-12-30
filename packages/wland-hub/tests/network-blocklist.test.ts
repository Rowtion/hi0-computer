import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BLOCKED_LOCAL_HOSTNAME_SUFFIXES,
  DEFAULT_DENIED_V4,
  DEFAULT_DENIED_V6,
  hasBlockedLocalHostnameSuffix,
  isCgnatIpv4,
  isDeniedIpAddress,
  isLoopbackHostname,
  isLoopbackRemoteAddress,
  isNonPublicHostname,
  isPrivateIpv4,
  isPrivateOrLoopbackIpv4,
  isRfc1918Ipv4,
  normalizeNetworkHostname,
} from '../src/network-blocklist.js';

test('DEFAULT_DENIED_V4 and DEFAULT_DENIED_V6 are separate BlockList instances enforcing all 15 IPv4 and 11 IPv6 rules', () => {
  assert.notEqual(DEFAULT_DENIED_V4, DEFAULT_DENIED_V6);

  const deniedV4Samples = [
    '0.0.0.0', // 0.0.0.0/8 Unspecified
    '10.0.0.1', // 10.0.0.0/8 RFC 1918
    '100.64.0.1', // 100.64.0.0/10 RFC 6598 CGNAT
    '100.100.100.200', // Alibaba metadata inside CGNAT
    '127.0.0.1', // 127.0.0.0/8 Loopback
    '168.63.129.16', // Azure WireServer
    '169.254.169.254', // 169.254.0.0/16 Link-local / IMDS
    '172.16.0.1', // 172.16.0.0/12 RFC 1918
    '192.0.0.192', // 192.0.0.0/24 IETF Protocol Assignments / OCI
    '192.0.2.1', // 192.0.2.0/24 TEST-NET-1
    '192.168.1.1', // 192.168.0.0/16 RFC 1918
    '198.18.0.1', // 198.18.0.0/15 Benchmarking / Fake-IP
    '198.51.100.1', // 198.51.100.0/24 TEST-NET-2
    '203.0.113.1', // 203.0.113.0/24 TEST-NET-3
    '224.0.0.1', // 224.0.0.0/4 Multicast
    '240.0.0.1', // 240.0.0.0/4 Reserved / Broadcast
  ];

  for (const ip of deniedV4Samples) {
    assert.equal(DEFAULT_DENIED_V4.check(ip, 'ipv4'), true, `Expected IPv4 ${ip} to be denied`);
    assert.equal(isDeniedIpAddress(ip), true, `Expected isDeniedIpAddress(${ip}) to be true`);
  }

  const allowedV4Samples = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '140.82.121.4'];
  for (const ip of allowedV4Samples) {
    assert.equal(DEFAULT_DENIED_V4.check(ip, 'ipv4'), false, `Expected public IPv4 ${ip} to be allowed`);
    assert.equal(isDeniedIpAddress(ip), false, `Expected isDeniedIpAddress(${ip}) to be false`);
  }

  const deniedV6Samples = [
    '::', // Unspecified
    '::1', // Loopback
    '::ffff:127.0.0.1', // IPv4-mapped loopback
    '::ffff:8.8.8.8', // IPv4-mapped public IPv4 (all ::ffff:0:0/96 blocked)
    '::ffff:7f00:1', // Hex-normalized IPv4-mapped IPv6
    '64:ff9b::1', // NAT64 well-known prefix
    '64:ff9b:1::1', // NAT64 local-use
    '100::1', // Discard-only
    '2001::1', // Teredo
    '2002:7f00:1::1', // 6to4
    'fc00::1', // Unique local
    'fd20:ce::254', // GCP IPv6 metadata inside fc00::/7
    'fe80::1', // Link-local
    'ff02::1', // Multicast
  ];

  for (const ip of deniedV6Samples) {
    assert.equal(DEFAULT_DENIED_V6.check(ip, 'ipv6'), true, `Expected IPv6 ${ip} to be denied`);
    assert.equal(isDeniedIpAddress(ip), true, `Expected isDeniedIpAddress(${ip}) to be true`);
  }

  const allowedV6Samples = ['2606:4700:4700::1111', '2001:4860:4860::8888'];
  for (const ip of allowedV6Samples) {
    assert.equal(DEFAULT_DENIED_V6.check(ip, 'ipv6'), false, `Expected public IPv6 ${ip} to be allowed`);
    assert.equal(isDeniedIpAddress(ip), false, `Expected isDeniedIpAddress(${ip}) to be false`);
  }
});

test('normalizeNetworkHostname strips whitespace, casing, IPv6 brackets, zone IDs, and trailing dots', () => {
  assert.equal(normalizeNetworkHostname('  Example.COM.  '), 'example.com');
  assert.equal(normalizeNetworkHostname('foo.localhost...'), 'foo.localhost');
  assert.equal(normalizeNetworkHostname('[::1]'), '::1');
  assert.equal(normalizeNetworkHostname('[FE80::1%eth0]'), 'fe80::1');
  assert.equal(normalizeNetworkHostname('   '), '');
  assert.equal(normalizeNetworkHostname('...'), '');
});

test('isDeniedIpAddress handles bracketed/zoned IPv6 literals and returns false for non-IP hostnames', () => {
  assert.equal(isDeniedIpAddress('[::1]'), true);
  assert.equal(isDeniedIpAddress('[fe80::1%en0]'), true);
  assert.equal(isDeniedIpAddress('[2606:4700:4700::1111]'), false);
  assert.equal(isDeniedIpAddress('example.com'), false);
  assert.equal(isDeniedIpAddress('localhost'), false);
  assert.equal(isDeniedIpAddress(''), false);
});

test('BLOCKED_LOCAL_HOSTNAME_SUFFIXES and hasBlockedLocalHostnameSuffix match all 7 reserved suffixes', () => {
  assert.deepEqual(BLOCKED_LOCAL_HOSTNAME_SUFFIXES, [
    '.localhost',
    '.local',
    '.lan',
    '.internal',
    '.home',
    '.corp',
    '.intranet',
  ]);

  const blockedHosts = [
    'app.localhost',
    'APP.LOCALHOST.',
    'printer.local',
    'router.lan',
    'metadata.google.internal',
    'nas.home',
    'portal.corp',
    'wiki.intranet',
  ];
  for (const host of blockedHosts) {
    assert.equal(hasBlockedLocalHostnameSuffix(host), true, `Expected ${host} to match blocked suffix`);
  }

  const allowedHosts = [
    'github.com',
    'objects.githubusercontent.com',
    'local.example.com',
    'internal.example.org',
    'notlocalhost',
    '',
  ];
  for (const host of allowedHosts) {
    assert.equal(hasBlockedLocalHostnameSuffix(host), false, `Expected ${host} not to match blocked suffix`);
  }
});

test('isLoopbackRemoteAddress handles IPv4, IPv6, bracketed IPv6, expanded IPv6, and IPv4-mapped loopback while rejecting hostnames', () => {
  const loopbackAddresses = [
    '127.0.0.1',
    '  127.0.0.1  ',
    '127.0.0.2',
    '::1',
    '[::1]',
    '[::1%lo0]',
    '::ffff:127.0.0.1',
    '::FFFF:127.0.0.1',
    '::ffff:7f00:1',
    '0:0:0:0:0:0:0:1',
    '[0:0:0:0:0:0:0:1]',
  ];
  for (const addr of loopbackAddresses) {
    assert.equal(isLoopbackRemoteAddress(addr), true, `Expected ${addr} to be loopback remote address`);
  }

  const nonLoopbackAddresses = [
    undefined,
    '',
    '   ',
    'localhost',
    '10.0.0.1',
    '192.168.1.1',
    '8.8.8.8',
    '::',
    '::ffff:10.0.0.1',
    'fe80::1',
    '2606:4700:4700::1111',
  ];
  for (const addr of nonLoopbackAddresses) {
    assert.equal(isLoopbackRemoteAddress(addr), false, `Expected ${String(addr)} not to be loopback remote address`);
  }
});

test('isLoopbackHostname handles localhost, URL-bracketed [::1], and IP loopback literals', () => {
  const loopbackHosts = [
    'localhost',
    'LOCALHOST.',
    '127.0.0.1',
    new URL('http://[::1]:17700/api').hostname,
    '::1',
    '::ffff:127.0.0.1',
    '0:0:0:0:0:0:0:1',
  ];
  for (const host of loopbackHosts) {
    assert.equal(isLoopbackHostname(host), true, `Expected ${host} to be loopback hostname`);
  }

  const nonLoopbackHosts = [
    undefined,
    '',
    'sub.localhost',
    'example.com',
    '192.168.1.1',
    '10.0.0.1',
    '[2606:4700:4700::1111]',
  ];
  for (const host of nonLoopbackHosts) {
    assert.equal(isLoopbackHostname(host), false, `Expected ${String(host)} not to be loopback hostname`);
  }
});

test('private IPv4 helpers separate RFC 1918 LAN addresses from CGNAT, loopback, link-local, and malformed octets', () => {
  const rfc1918 = ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.42'];
  for (const ip of rfc1918) {
    assert.equal(isRfc1918Ipv4(ip), true);
    assert.equal(isCgnatIpv4(ip), false);
    assert.equal(isPrivateIpv4(ip), true);
    assert.equal(isPrivateIpv4(ip, { includeCgnat: true }), true);
    assert.equal(isPrivateOrLoopbackIpv4(ip), true);
  }

  const cgnat = ['100.64.0.1', '100.100.100.200', '100.127.255.254'];
  for (const ip of cgnat) {
    assert.equal(isRfc1918Ipv4(ip), false);
    assert.equal(isCgnatIpv4(ip), true);
    assert.equal(isPrivateIpv4(ip), false);
    assert.equal(isPrivateIpv4(ip, { includeCgnat: true }), true);
    assert.equal(isPrivateOrLoopbackIpv4(ip), false);
    assert.equal(isPrivateOrLoopbackIpv4(ip, { includeCgnat: true }), true);
  }

  // Loopback is excluded from non-loopback private helpers but included in isPrivateOrLoopbackIpv4
  assert.equal(isRfc1918Ipv4('127.0.0.1'), false);
  assert.equal(isPrivateIpv4('127.0.0.1', { includeCgnat: true }), false);
  assert.equal(isPrivateOrLoopbackIpv4('127.0.0.1'), true);

  // Link-local, public, IPv6, and out-of-range octets are excluded from all LAN/private IPv4 helpers
  const rejected = [
    '169.254.169.254',
    '168.63.129.16',
    '0.0.0.0',
    '8.8.8.8',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '10.999.0.1',
    '192.168.1',
    '::ffff:192.168.1.1',
    '::1',
    'localhost',
  ];
  for (const ip of rejected) {
    assert.equal(isRfc1918Ipv4(ip), false, `Expected isRfc1918Ipv4(${ip}) to be false`);
    assert.equal(isCgnatIpv4(ip), false, `Expected isCgnatIpv4(${ip}) to be false`);
    assert.equal(isPrivateIpv4(ip, { includeCgnat: true }), false, `Expected isPrivateIpv4(${ip}) to be false`);
    assert.equal(
      isPrivateOrLoopbackIpv4(ip, { includeCgnat: true }),
      false,
      `Expected isPrivateOrLoopbackIpv4(${ip}) to be false`,
    );
  }
});

test('isNonPublicHostname blocks empty hosts, single-label names, reserved suffixes, and denied IPs while allowing public hosts', () => {
  const nonPublic = [
    '',
    '   ',
    'localhost',
    'ip6-localhost',
    'ip6-loopback',
    'intranet',
    'app.localhost',
    'printer.local',
    'router.lan',
    'metadata.google.internal',
    'nas.home',
    'portal.corp',
    'wiki.intranet',
    '127.0.0.1',
    '10.0.0.1',
    '168.63.129.16',
    '169.254.169.254',
    '192.0.0.192',
    '[::1]',
    '[fe80::1%eth0]',
    '[fd20:ce::254]',
    '[::ffff:8.8.8.8]',
  ];
  for (const host of nonPublic) {
    assert.equal(isNonPublicHostname(host), true, `Expected ${host} to be non-public`);
  }

  const publicHosts = [
    'example.com',
    'github.com',
    'Example.ORG.',
    '1.1.1.1',
    '93.184.216.34',
    '[2606:4700:4700::1111]',
  ];
  for (const host of publicHosts) {
    assert.equal(isNonPublicHostname(host), false, `Expected ${host} to be public`);
  }
});
