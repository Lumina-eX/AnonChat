import { BlockList, isIP } from "node:net";

/**
 * Private, loopback, link-local, shared, documentation, multicast and
 * reserved ranges that the link preview fetcher must never connect to.
 */
const IPV4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4], // includes 255.255.255.255
];

const IPV6_BLOCKED: Array<[string, number]> = [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
  ["100::", 64],
];

const ipv4List = new BlockList();
for (const [network, prefix] of IPV4_BLOCKED) ipv4List.addSubnet(network, prefix, "ipv4");

const ipv6List = new BlockList();
for (const [network, prefix] of IPV6_BLOCKED) ipv6List.addSubnet(network, prefix, "ipv6");

/** Expands an IPv6 address (optionally with a trailing dotted IPv4) into 8 16-bit groups. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();

  // Rewrite a trailing dotted IPv4 ("::ffff:1.2.3.4") as two hex groups.
  const lastColon = text.lastIndexOf(":");
  const maybeV4 = text.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    if (isIP(maybeV4) !== 4) return null;
    const [a, b, c, d] = maybeV4.split(".").map(Number);
    text =
      text.slice(0, lastColon + 1) +
      ((a << 8) | b).toString(16) +
      ":" +
      ((c << 8) | d).toString(16);
  }

  const parts = text.split("::");
  if (parts.length > 2) return null;
  const parse = (chunk: string) =>
    chunk === "" ? [] : chunk.split(":").map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  const head = parse(parts[0]);
  let groups: number[];
  if (parts.length === 2) {
    const rest = parse(parts[1]);
    const zeros = 8 - head.length - rest.length;
    if (zeros < 1) return null;
    groups = [...head, ...new Array<number>(zeros).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

/** Returns the IPv4 address embedded in an IPv4-mapped, IPv4-compatible or NAT64 IPv6 address. */
function embeddedIpv4(address: string): string | null {
  const groups = ipv6Groups(address);
  if (!groups) return null;
  const toV4 = () =>
    [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");

  const firstFiveZero = groups.slice(0, 5).every((g) => g === 0);
  // ::ffff:a.b.c.d (IPv4-mapped)
  if (firstFiveZero && groups[5] === 0xffff) return toV4();
  // ::a.b.c.d (deprecated IPv4-compatible); :: and ::1 are handled by the IPv6 list.
  if (firstFiveZero && groups[5] === 0 && (groups[6] !== 0 || groups[7] > 1)) return toV4();
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    return toV4();
  }
  return null;
}

/**
 * Returns true when `ip` is in a blocked range, or is not a valid IP at all
 * (fail closed). IPv4 addresses embedded in IPv6 are checked as IPv4.
 */
export function isBlockedAddress(ip: string): boolean {
  if (typeof ip !== "string") return true;
  const address = ip.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const version = isIP(address);

  if (version === 4) return ipv4List.check(address, "ipv4");
  if (version !== 6) return true;

  const v4 = embeddedIpv4(address);
  if (v4) return ipv4List.check(v4, "ipv4");
  return ipv6List.check(address, "ipv6");
}

/**
 * Returns true for hostnames that must never be fetched: localhost and its
 * subdomains, `.local` and `.internal` names, and blocked IP literals.
 */
export function isBlockedHostname(host: string): boolean {
  if (typeof host !== "string") return true;
  const name = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!name) return true;
  if (isIP(name.replace(/%.*$/, ""))) return isBlockedAddress(name);
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name.endsWith(".local") ||
    name.endsWith(".internal")
  );
}
