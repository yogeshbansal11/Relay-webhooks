import dns from 'node:dns';
import net, { BlockList, type LookupFunction } from 'node:net';
import { AppError } from './errors';

/**
 * SSRF protection ("Server-Side Request Forgery").
 *
 * Relay sends HTTP requests to URLs that customers give it. Without protection, someone could
 * register http://169.254.169.254/ (the cloud metadata service, which hands out credentials),
 * http://localhost:5432, or http://10.0.0.5/admin, and make OUR server call OUR private network.
 *
 * So we refuse any address that is private, local or reserved, in two places:
 *   1. When an endpoint is registered: a quick check of the URL itself (gives a clear 400 error).
 *   2. When we actually connect: we check the IP address the hostname resolves to, right before
 *      connecting. This is the check that really matters. A hostname can look harmless and still
 *      resolve to 127.0.0.1, or change what it resolves to after registration ("DNS rebinding").
 */

const blocked = new BlockList();
// IPv4
blocked.addSubnet('0.0.0.0', 8, 'ipv4'); // "this network"
blocked.addSubnet('10.0.0.0', 8, 'ipv4'); // private
blocked.addSubnet('100.64.0.0', 10, 'ipv4'); // carrier-grade NAT
blocked.addSubnet('127.0.0.0', 8, 'ipv4'); // loopback (localhost)
blocked.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local, includes cloud metadata 169.254.169.254
blocked.addSubnet('172.16.0.0', 12, 'ipv4'); // private
blocked.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF protocol assignments
blocked.addSubnet('192.168.0.0', 16, 'ipv4'); // private
blocked.addSubnet('198.18.0.0', 15, 'ipv4'); // benchmarking
blocked.addSubnet('224.0.0.0', 4, 'ipv4'); // multicast
blocked.addSubnet('240.0.0.0', 4, 'ipv4'); // reserved, includes broadcast
// IPv6
blocked.addAddress('::', 'ipv6'); // unspecified
blocked.addAddress('::1', 'ipv6'); // loopback
blocked.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64: can map to any IPv4, including private ones
blocked.addSubnet('fc00::', 7, 'ipv6'); // unique local (private)
blocked.addSubnet('fe80::', 10, 'ipv6'); // link-local
blocked.addSubnet('ff00::', 8, 'ipv6'); // multicast

/** true if an IP address is private, local or reserved (not on the public internet). */
export function isPrivateAddress(address: string): boolean {
  // "::ffff:127.0.0.1" is an IPv4 address written as IPv6. Check the IPv4 part.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPrivateAddress(mapped[1]!);

  const family = net.isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) return blocked.check(address, 'ipv6');
  return true; // Not a valid IP: refuse to be safe.
}

export class BlockedDestinationError extends Error {
  readonly code = 'ERR_BLOCKED_DESTINATION';
  constructor(host: string, address: string) {
    super(`Blocked: ${host} resolves to ${address}, a private or reserved address`);
  }
}

/** URL hostnames keep brackets around IPv6 addresses ("[::1]"). */
function bareHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

/**
 * Quick check at registration time. Catches obvious cases (localhost, private IPs written in
 * the URL). Hostnames are only fully checked at connection time, by safeLookup().
 */
export function assertPublicUrl(rawUrl: string): void {
  const host = bareHostname(new URL(rawUrl)).toLowerCase();
  const isLocalName = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local');
  if (isLocalName || (net.isIP(host) !== 0 && isPrivateAddress(host))) {
    throw new AppError(
      400,
      'destination_not_allowed',
      'Webhook URLs must point to a public internet address, not a private or local one',
    );
  }
}

/** If the URL's host is an IP address that is private, returns an error message. Otherwise null. */
export function blockedIpLiteral(url: URL): string | null {
  const host = bareHostname(url);
  // Node does NOT call the DNS lookup for IP addresses, so safeLookup() can't catch these.
  return net.isIP(host) !== 0 && isPrivateAddress(host)
    ? `Blocked: ${host} is a private or reserved address`
    : null;
}

/**
 * A replacement for the normal DNS lookup, used when connecting to a receiver.
 * It resolves the hostname as usual, then refuses if ANY of the addresses is private.
 * Because the check happens on the exact address we connect to, DNS rebinding can't get around it.
 */
export const safeLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err, '', 0);
      return;
    }
    const bad = addresses.find((a) => isPrivateAddress(a.address));
    if (bad) {
      callback(new BlockedDestinationError(hostname, bad.address), '', 0);
      return;
    }
    if (options.all) {
      (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, addresses);
    } else {
      const first = addresses[0]!;
      callback(null, first.address, first.family);
    }
  });
};
