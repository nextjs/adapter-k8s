// src/pool-server/ssrf.ts
// Shared IP address classification and DNS-pinned lookup used by both `/_next/image`
// (strict global-unicast policy) and HTTP `external-rewrite` proxying (blocks cloud metadata,
// link-local, unspecified, reserved, and loopback by default; optionally blocks RFC1918/ULA).
import dns from "node:dns/promises";
import type { LookupOptions } from "node:dns";
import { isIP } from "node:net";

export type AddressCategory =
  | "metadata"
  | "linkLocal"
  | "loopback"
  | "private"
  | "unspecified"
  | "reserved"
  | "public";

export type SsrfPolicy =
  | { readonly mode: "public-only" }
  | {
      readonly mode: "external-rewrite";
      /** Also block RFC1918, CGNAT, and IPv6 ULA private ranges (default: false). */
      readonly blockPrivateAddresses?: boolean;
      /** Allow loopback targets 127.0.0.0/8 and ::1 (default: false; local dev/testing only). */
      readonly allowLoopback?: boolean;
    };

export type ExternalRewritePolicy = Extract<SsrfPolicy, { mode: "external-rewrite" }>;

export const PUBLIC_ONLY_POLICY: SsrfPolicy = { mode: "public-only" };

export const DEFAULT_EXTERNAL_REWRITE_POLICY: ExternalRewritePolicy = {
  mode: "external-rewrite",
  blockPrivateAddresses: false,
  allowLoopback: false,
};

export function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function classifyIPv4(ip: string): AddressCategory {
  const parts = ip.split(".").map((p) => parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return "reserved";
  }
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  const c = parts[2] ?? 0;
  const d = parts[3] ?? 0;

  // Aligned with the IANA IPv4 Special-Purpose Address Registry. More-specific globally
  // reachable assignments inside 192.0.0.0/24 (PCP/TURN anycast) are the only exceptions.
  if (a === 0) return "unspecified"; // 0.0.0.0/8 "this host"
  if (a === 127) return "loopback"; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) {
    // 169.254.169.254 is cloud IMDS (GCP/AWS/Azure); the full 169.254/16 link-local block
    // is blocked under every policy.
    return c === 169 && d === 254 ? "metadata" : "linkLocal";
  }
  if (a === 10) return "private"; // 10/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return "private"; // 172.16/12 RFC1918
  if (a === 192 && b === 168) return "private"; // 192.168/16 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return "private"; // 100.64/10 CGNAT / VPC
  if (a === 192 && b === 0 && c === 0) {
    if (d === 9 || d === 10) return "public"; // PCP/TURN anycast: globally reachable
    return "reserved"; // IETF protocol assignments, otherwise non-global
  }
  if (a === 192 && b === 0 && c === 2) return "reserved"; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return "reserved"; // deprecated 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return "reserved"; // benchmarking 198.18/15
  if (a === 198 && b === 51 && c === 100) return "reserved"; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return "reserved"; // TEST-NET-3
  if (a >= 224) return "reserved"; // multicast / future reserved
  return "public";
}

function parseIPv6(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  const zone = addr.indexOf("%");
  if (zone !== -1) addr = addr.slice(0, zone);
  // A trailing dotted quad (`::ffff:1.2.3.4`, `::1.2.3.4`) contributes the low 32 bits.
  let tail: number[] = [];
  const dotted = addr.match(/:((?:\d{1,3}\.){3}\d{1,3})$/);
  if (dotted?.[1]) {
    const octets = dotted[1].split(".").map((o) => Number(o));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    tail = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
    addr = addr.slice(0, addr.length - dotted[1].length) + "0:0";
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const g of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0] ?? "");
  const rest = halves.length === 2 ? toGroups(halves[1] ?? "") : null;
  if (!head || (halves.length === 2 && !rest)) return null;
  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest!.length;
    if (fill < 0) return null;
    groups = [...head, ...Array.from({ length: fill }, () => 0), ...rest!];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  if (tail.length === 2) {
    groups[6] = tail[0]!;
    groups[7] = tail[1]!;
  }
  return groups;
}

function ipv4FromGroups(g: number[]): string {
  return `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
}

function isZeroRange(g: number[], from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (g[i] !== 0) return false;
  return true;
}

/**
 * S23 (SECURITY). Classify an IPv6 address by parsing it into 16-bit groups rather than
 * prefix-matching strings, so hex-normalized URL forms (`::ffff:a9fe:a9fe`), NAT64
 * (`64:ff9b::/96`), 6to4 (`2002::/16`), link-local (`fe80::/10`), and AWS IPv6 IMDS
 * (`fd00:ec2::254`) are all classified consistently.
 */
function classifyIPv6(ip: string): AddressCategory {
  const g = parseIPv6(ip);
  if (!g) return "reserved"; // unparseable → unsafe
  const isZero = (upto: number): boolean => g.slice(0, upto).every((x) => x === 0);

  // Unspecified :: and loopback ::1
  if (isZero(8)) return "unspecified";
  if (isZero(7) && g[7] === 1) return "loopback";
  // IPv4-mapped ::ffff:a.b.c.d — in either dotted or hex spelling.
  if (isZero(5) && g[5] === 0xffff) {
    return classifyIPv4(ipv4FromGroups(g));
  }
  // IPv4-compatible ::a.b.c.d (deprecated, classify rather than guess).
  if (isZero(6) && (g[6] !== 0 || g[7] !== 0)) {
    return classifyIPv4(ipv4FromGroups(g));
  }
  // NAT64 well-known prefix 64:ff9b::/96 — routes to the embedded IPv4 on DNS64/NAT64 clusters.
  if (g[0] === 0x0064 && g[1] === 0xff9b && isZeroRange(g, 2, 6)) {
    return classifyIPv4(ipv4FromGroups(g));
  }
  // Local-use NAT64 prefix 64:ff9b:1::/48 (RFC 8215) translates embedded IPv4 addresses at
  // multiple RFC 6052 prefix lengths, including cloud IMDS and loopback. Classify as "reserved"
  // (not "private") so default external-rewrite policies (blockPrivateAddresses: false) never
  // permit reaching IMDS or loopback through local-use NAT64.
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return "reserved";
  // 6to4 2002::/16 embeds an IPv4 address in the next 32 bits.
  if (g[0] === 0x2002) {
    return classifyIPv4(`${g[1]! >> 8}.${g[1]! & 0xff}.${g[2]! >> 8}.${g[2]! & 0xff}`);
  }
  // AWS EC2 IPv6 Instance Metadata Service (fd00:ec2::254) sits inside ULA fc00::/7 — classify
  // as metadata BEFORE ULA so private-address allow policies never permit reaching IMDS.
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && isZeroRange(g, 2, 7) && g[7] === 0x0254) {
    return "metadata";
  }
  // Link-local fe80::/10
  if ((g[0]! & 0xffc0) === 0xfe80) return "linkLocal";
  // Unique Local Addresses fc00::/7
  if ((g[0]! & 0xfe00) === 0xfc00) return "private";

  // Default-deny IPv6 space outside the currently allocated global-unicast 2000::/3 block.
  if ((g[0]! & 0xe000) !== 0x2000) return "reserved";

  // IANA's 2001::/23 protocol-assignment parent is non-global unless a more-specific registry
  // entry says otherwise.
  if (g[0] === 0x2001 && (g[1]! & 0xfe00) === 0) {
    const exactAnycast =
      g[1] === 0x0001 &&
      isZeroRange(g, 2, 7) &&
      (g[7] === 0x0001 || g[7] === 0x0002 || g[7] === 0x0003);
    const globallyReachableProtocolAssignment =
      g[1] === 0x0003 ||
      (g[1] === 0x0004 && g[2] === 0x0112) ||
      (g[1]! & 0xfff0) === 0x0020 ||
      (g[1]! & 0xfff0) === 0x0030;
    if (!exactAnycast && !globallyReachableProtocolAssignment) return "reserved";
  }

  if (g[0] === 0x2001 && g[1] === 0x0db8) return "reserved"; // documentation
  if (g[0] === 0x3fff && (g[1]! & 0xf000) === 0) return "reserved"; // documentation 3fff::/20
  return "public";
}

export function classifyIpAddress(ip: string): AddressCategory {
  const bare = stripIpv6Brackets(ip);
  const kind = isIP(bare);
  if (kind === 4) return classifyIPv4(bare);
  if (kind === 6) return classifyIPv6(bare);
  return "reserved"; // unparseable → treat as unsafe
}

/**
 * Retained name for backwards compatibility with existing callers/tests: `true` means
 * non-global/special-purpose, not only RFC1918 private space.
 */
export function isPrivateAddress(ip: string): boolean {
  return classifyIpAddress(ip) !== "public";
}

export function isAddressAllowed(ip: string, policy: SsrfPolicy): boolean {
  const category = classifyIpAddress(ip);
  if (category === "public") return true;
  if (policy.mode === "public-only") return false;
  if (
    category === "metadata" ||
    category === "linkLocal" ||
    category === "unspecified" ||
    category === "reserved"
  ) {
    return false;
  }
  if (category === "loopback") return policy.allowLoopback === true;
  // category === "private" (RFC1918, CGNAT, IPv6 ULA except AWS IMDS): allowed by default for
  // cluster-internal services unless blockPrivateAddresses is enabled.
  return policy.blockPrivateAddresses !== true;
}

export async function hostResolvesAllowed(hostname: string, policy: SsrfPolicy): Promise<boolean> {
  const bare = stripIpv6Brackets(hostname);
  if (isIP(bare)) return isAddressAllowed(bare, policy);
  try {
    const records = await dns.lookup(bare, { all: true });
    if (records.length === 0) return false;
    return records.every((r) => isAddressAllowed(r.address, policy));
  } catch {
    return false;
  }
}

export async function hostResolvesToPublicOnly(hostname: string): Promise<boolean> {
  return hostResolvesAllowed(hostname, PUBLIC_ONLY_POLICY);
}

/**
 * Validate an external-rewrite URL BEFORE dialing. Enforces http(s): with no embedded
 * credentials, strips IPv6 brackets for Node's `http(s).request({ hostname })`, and applies
 * the policy to IP literals up front — because Node skips custom `lookup` callbacks when
 * `hostname` is an IP literal.
 */
export function validateExternalRewriteTarget(
  target: URL,
  policy: SsrfPolicy = DEFAULT_EXTERNAL_REWRITE_POLICY,
): { ok: true; hostname: string } | { ok: false; reason: string } {
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { ok: false, reason: `unsupported protocol ${target.protocol}` };
  }
  if (target.username !== "" || target.password !== "") {
    return { ok: false, reason: "credentials are not allowed in external rewrite URLs" };
  }
  const bare = stripIpv6Brackets(target.hostname);
  if (!bare) {
    return { ok: false, reason: "empty external rewrite hostname" };
  }
  if (isIP(bare) !== 0 && !isAddressAllowed(bare, policy)) {
    return {
      ok: false,
      reason: `blocked ${classifyIpAddress(bare)} address ${bare}`,
    };
  }
  return { ok: true, hostname: bare };
}

export type PinnedLookupFn = (
  hostname: string,
  options: LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | import("node:dns").LookupAddress[],
    family?: number,
  ) => void,
) => void;

/**
 * A DNS lookup callback that ONLY yields addresses permitted by `policy` (respecting
 * `options.family` when specified), closing the TOCTOU / DNS-rebinding window between
 * preflight validation and socket connect.
 */
export function createPinnedLookup(policy: SsrfPolicy): PinnedLookupFn {
  return (hostname, options, callback) => {
    const bare = stripIpv6Brackets(hostname);
    const requestedFamily =
      options.family === 4 || options.family === "IPv4"
        ? 4
        : options.family === 6 || options.family === "IPv6"
          ? 6
          : undefined;
    const ipKind = isIP(bare);
    if (ipKind !== 0) {
      if (requestedFamily !== undefined && ipKind !== requestedFamily) {
        callback(
          Object.assign(
            new Error(
              `host IPv${ipKind} literal does not match requested IPv${requestedFamily} family`,
            ),
            { code: "EAI_FAIL" },
          ),
          "",
          undefined,
        );
        return;
      }
      if (!isAddressAllowed(bare, policy)) {
        callback(
          Object.assign(new Error(`host resolves to blocked ${classifyIpAddress(bare)} address`), {
            code: "EAI_FAIL",
          }),
          "",
          undefined,
        );
        return;
      }
      if (options.all) {
        callback(null, [{ address: bare, family: ipKind }], undefined);
      } else {
        callback(null, bare, ipKind);
      }
      return;
    }
    dns
      .lookup(bare, { all: true })
      .then((records) => {
        const familyMatched =
          requestedFamily !== undefined
            ? records.filter((r) => r.family === requestedFamily)
            : records;
        const allowed = familyMatched.filter((r) => isAddressAllowed(r.address, policy));
        if (allowed.length === 0) {
          callback(
            Object.assign(new Error("host resolves to blocked address"), { code: "EAI_FAIL" }),
            "",
            undefined,
          );
          return;
        }
        if (options.all) {
          callback(null, allowed, undefined);
        } else {
          const first = allowed[0]!;
          callback(null, first.address, first.family);
        }
      })
      .catch((err) => callback(err as NodeJS.ErrnoException, "", undefined));
  };
}

export const pinnedPublicLookup: PinnedLookupFn = createPinnedLookup(PUBLIC_ONLY_POLICY);
