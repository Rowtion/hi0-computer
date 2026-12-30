import { BlockList, isIP } from 'node:net';

/**
 * Hardened non-public IP blocklists combining stripe/smokescreen IP policy
 * and anthropics/sandbox-runtime cloud metadata / local interface guards.
 *
 * Kept as separate IPv4 and IPv6 BlockList instances because Node's BlockList
 * maps IPv4 checks onto `::ffff:0:0/96` if both families share one BlockList.
 */
function buildDeniedV4BlockList(): BlockList {
  const bl = new BlockList();
  bl.addSubnet('0.0.0.0', 8, 'ipv4'); // Unspecified
  bl.addSubnet('10.0.0.0', 8, 'ipv4'); // RFC 1918
  bl.addSubnet('100.64.0.0', 10, 'ipv4'); // RFC 6598 CGNAT (incl. Alibaba 100.100.100.200)
  bl.addSubnet('127.0.0.0', 8, 'ipv4'); // Loopback
  bl.addSubnet('169.254.0.0', 16, 'ipv4'); // Link-local & AWS/GCP/Azure IMDS
  bl.addSubnet('172.16.0.0', 12, 'ipv4'); // RFC 1918
  bl.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF Protocol Assignments (incl. OCI 192.0.0.192)
  bl.addSubnet('192.0.2.0', 24, 'ipv4'); // TEST-NET-1
  bl.addSubnet('192.168.0.0', 16, 'ipv4'); // RFC 1918
  bl.addSubnet('198.18.0.0', 15, 'ipv4'); // RFC 2544 Benchmarking / Proxy Fake-IP
  bl.addSubnet('198.51.100.0', 24, 'ipv4'); // TEST-NET-2
  bl.addSubnet('203.0.113.0', 24, 'ipv4'); // TEST-NET-3
  bl.addSubnet('224.0.0.0', 4, 'ipv4'); // Multicast
  bl.addSubnet('240.0.0.0', 4, 'ipv4'); // Reserved / Broadcast
  // Cloud metadata outside RFC1918/link-local (from sandbox-runtime)
  bl.addAddress('168.63.129.16', 'ipv4'); // Azure WireServer
  return bl;
}

function buildDeniedV6BlockList(): BlockList {
  const bl = new BlockList();
  bl.addAddress('::', 'ipv6');
  bl.addAddress('::1', 'ipv6');
  bl.addSubnet('::ffff:0:0', 96, 'ipv6'); // IPv4-mapped IPv6
  bl.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 well-known prefix
  bl.addSubnet('64:ff9b:1::', 48, 'ipv6'); // NAT64 local-use
  bl.addSubnet('100::', 64, 'ipv6'); // Discard-only
  bl.addSubnet('2001::', 32, 'ipv6'); // Teredo (embeds IPv4)
  bl.addSubnet('2002::', 16, 'ipv6'); // 6to4 (embeds IPv4)
  bl.addSubnet('fc00::', 7, 'ipv6'); // Unique Local (incl. AWS fd00:ec2::/32, GCP fd20:ce::254, etc.)
  bl.addSubnet('fe80::', 10, 'ipv6'); // Link-local
  bl.addSubnet('ff00::', 8, 'ipv6'); // Multicast
  return bl;
}

function buildIpv4BlockList(subnets: ReadonlyArray<readonly [string, number]>): BlockList {
  const bl = new BlockList();
  for (const [net, prefix] of subnets) bl.addSubnet(net, prefix, 'ipv4');
  return bl;
}

export const DEFAULT_DENIED_V4: BlockList = buildDeniedV4BlockList();
export const DEFAULT_DENIED_V6: BlockList = buildDeniedV6BlockList();

const RFC1918_V4 = buildIpv4BlockList([
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
]);
const CGNAT_V4 = buildIpv4BlockList([['100.64.0.0', 10]]);
const LOOPBACK_V4 = buildIpv4BlockList([['127.0.0.0', 8]]);
const LOOPBACK_V6 = (() => {
  const bl = new BlockList();
  bl.addAddress('::1', 'ipv6');
  bl.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');
  return bl;
})();

export const BLOCKED_LOCAL_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.lan',
  '.internal',
  '.home',
  '.corp',
  '.intranet',
] as const;

/**
 * Normalize a raw hostname or IP literal for SSRF guard checks:
 * trims whitespace, lowercases, strips IPv6 brackets and zone IDs, and removes trailing dots.
 */
export function normalizeNetworkHostname(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%', 1)[0] ?? '';
  return trimmed.replace(/\.+$/, '');
}

/**
 * Check whether an IPv4 or IPv6 literal falls within the canonical non-public/reserved blocklists.
 * Returns `false` for public IP literals and non-IP strings.
 */
export function isDeniedIpAddress(rawIp: string): boolean {
  const ip = normalizeNetworkHostname(rawIp);
  const ipVersion = isIP(ip);
  if (ipVersion === 4) {
    return DEFAULT_DENIED_V4.check(ip, 'ipv4');
  }
  if (ipVersion === 6) {
    return DEFAULT_DENIED_V6.check(ip, 'ipv6');
  }
  return false;
}

/**
 * Check whether a hostname ends with one of the reserved local/internal hostname suffixes.
 */
export function hasBlockedLocalHostnameSuffix(hostname: string): boolean {
  const normalized = normalizeNetworkHostname(hostname);
  if (!normalized) return false;
  return BLOCKED_LOCAL_HOSTNAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

/** Check whether a socket remote IP literal is loopback (`127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/104`). */
export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const ip = normalizeNetworkHostname(remoteAddress);
  const ipVersion = isIP(ip);
  if (ipVersion === 4) return LOOPBACK_V4.check(ip, 'ipv4');
  if (ipVersion === 6) return LOOPBACK_V6.check(ip, 'ipv6');
  return false;
}

/** Check whether a hostname or IP literal refers to loopback (`localhost`, `127.0.0.0/8`, `[::1]`, `::ffff:127.0.0.1`, `0:0:0:0:0:0:0:1`). */
export function isLoopbackHostname(rawHost: string | undefined): boolean {
  if (!rawHost) return false;
  const host = normalizeNetworkHostname(rawHost);
  return Boolean(host) && (host === 'localhost' || isLoopbackRemoteAddress(host));
}

/** Check whether an IPv4 literal belongs to RFC 1918 LAN space (`10/8`, `172.16/12`, `192.168/16`). */
export function isRfc1918Ipv4(rawIp: string): boolean {
  const ip = rawIp.trim();
  return isIP(ip) === 4 && RFC1918_V4.check(ip, 'ipv4');
}

/** Check whether an IPv4 literal belongs to RFC 6598 CGNAT space (`100.64.0.0/10`). */
export function isCgnatIpv4(rawIp: string): boolean {
  const ip = rawIp.trim();
  return isIP(ip) === 4 && CGNAT_V4.check(ip, 'ipv4');
}

/** Check whether an IPv4 literal is non-loopback private (RFC 1918, plus CGNAT when `includeCgnat` is true). */
export function isPrivateIpv4(rawIp: string, options?: { includeCgnat?: boolean }): boolean {
  return isRfc1918Ipv4(rawIp) || (options?.includeCgnat === true && isCgnatIpv4(rawIp));
}

/** Check whether an IPv4 literal is loopback (`127/8`) or private (RFC 1918, plus CGNAT when `includeCgnat` is true). */
export function isPrivateOrLoopbackIpv4(rawIp: string, options?: { includeCgnat?: boolean }): boolean {
  const ip = rawIp.trim();
  return isIP(ip) === 4 && (LOOPBACK_V4.check(ip, 'ipv4') || isPrivateIpv4(ip, options));
}

/** Fail-closed SSRF guard rejecting empty hosts, denied IPs, reserved local suffixes, and single-label hostnames. */
export function isNonPublicHostname(rawHost: string): boolean {
  const host = normalizeNetworkHostname(rawHost);
  if (!host) return true;
  if (isIP(host) !== 0) return isDeniedIpAddress(host);
  return hasBlockedLocalHostnameSuffix(host) || !host.includes('.');
}
