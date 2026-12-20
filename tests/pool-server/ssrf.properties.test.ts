import { fc, it } from "@fast-check/vitest";
import { expect } from "vitest";
import {
  classifyIpAddress,
  isAddressAllowed,
  isPrivateAddress,
  PUBLIC_ONLY_POLICY,
  validateExternalRewriteTarget,
  type SsrfPolicy,
} from "../../src/pool-server/ssrf.js";

const octet = fc.integer({ min: 0, max: 255 });
const ipv4Tuple = fc.tuple(octet, octet, octet, octet);

function toHexGroup(hi: number, lo: number, pad: boolean, upper: boolean): string {
  const n = (hi << 8) | lo;
  const raw = n.toString(16);
  const padded = pad ? raw.padStart(4, "0") : raw;
  return upper ? padded.toUpperCase() : padded;
}

it.prop([ipv4Tuple, fc.boolean(), fc.boolean(), fc.boolean()])(
  "IPv4-mapped, NAT64 well-known, and 6to4 IPv6 spellings classify identically to their embedded IPv4 address",
  ([a, b, c, d], pad, upper, bracketed) => {
    const v4 = `${a}.${b}.${c}.${d}`;
    const expected = classifyIpAddress(v4);
    const g1 = toHexGroup(a, b, pad, upper);
    const g2 = toHexGroup(c, d, pad, upper);
    const wrap = (s: string) => (bracketed ? `[${s}]` : s);

    const representations = [
      wrap(`::ffff:${v4}`),
      wrap(`::FFFF:${g1}:${g2}`),
      wrap(`0:0:0:0:0:ffff:${g1}:${g2}`),
      wrap(`64:ff9b::${v4}`),
      wrap(`64:ff9b::${g1}:${g2}`),
      wrap(`2002:${g1}:${g2}::1`),
      wrap(`2002:${g1}:${g2}:abcd:ef01:2345:6789:1`),
    ];
    for (const rep of representations) {
      expect(classifyIpAddress(rep)).toBe(expected);
    }
  },
);

const policyArb: fc.Arbitrary<SsrfPolicy> = fc.oneof(
  fc.constant(PUBLIC_ONLY_POLICY),
  fc.record({
    mode: fc.constant("external-rewrite" as const),
    blockPrivateAddresses: fc.boolean(),
    allowLoopback: fc.boolean(),
  }),
);

it.prop([ipv4Tuple, policyArb])(
  "SSRF policies never allow metadata, link-local, unspecified, or reserved IPv4 addresses and keep strict-external equal to public-only",
  ([a, b, c, d], policy) => {
    const ip = `${a}.${b}.${c}.${d}`;
    const category = classifyIpAddress(ip);
    expect(isPrivateAddress(ip)).toBe(category !== "public");
    expect(isAddressAllowed(ip, PUBLIC_ONLY_POLICY)).toBe(category === "public");
    expect(
      isAddressAllowed(ip, {
        mode: "external-rewrite",
        blockPrivateAddresses: true,
        allowLoopback: false,
      }),
    ).toBe(category === "public");

    if (
      category === "metadata" ||
      category === "linkLocal" ||
      category === "unspecified" ||
      category === "reserved"
    ) {
      expect(isAddressAllowed(ip, policy)).toBe(false);
    }
  },
);

const u16 = fc.integer({ min: 0, max: 0xffff });
const ipv6Groups = fc.tuple(u16, u16, u16, u16, u16, u16, u16, u16);

it.prop([ipv6Groups, fc.boolean(), policyArb])(
  "IPv6 classification is invariant to leading-zero padding, case, and brackets, and never permits AWS IMDS or fe80::/10",
  (groups, upper, policy) => {
    const full = groups.map((g) => g.toString(16).padStart(4, "0")).join(":");
    const compact = groups.map((g) => g.toString(16)).join(":");
    const formatted = upper ? full.toUpperCase() : full;
    const cat = classifyIpAddress(compact);
    expect(classifyIpAddress(formatted)).toBe(cat);
    expect(classifyIpAddress(`[${formatted}]`)).toBe(cat);

    // AWS IPv6 IMDS is inside ULA fc00::/7 but must always be blocked under every policy.
    expect(classifyIpAddress("fd00:ec2::254")).toBe("metadata");
    expect(isAddressAllowed("fd00:ec2::254", policy)).toBe(false);
    expect(classifyIpAddress("fe80::1")).toBe("linkLocal");
    expect(isAddressAllowed("fe80::1", policy)).toBe(false);
    expect(classifyIpAddress("::")).toBe("unspecified");
    expect(isAddressAllowed("::", policy)).toBe(false);
  },
);

it.prop([
  fc.constantFrom("ftp:", "file:", "gopher:", "ws:", "wss:", "javascript:"),
  fc.stringMatching(/^[a-z]{1,8}$/),
])("validateExternalRewriteTarget rejects every non-http(s) protocol", (proto, host) => {
  const url = new URL(`${proto}//${host}.example.com/path`);
  expect(validateExternalRewriteTarget(url).ok).toBe(false);
});

it.prop([fc.stringMatching(/^[a-z0-9]{1,8}$/), fc.stringMatching(/^[a-z0-9]{0,8}$/), fc.boolean()])(
  "validateExternalRewriteTarget rejects embedded credentials",
  (user, pass, useUser) => {
    const creds = useUser ? `${user}:${pass}` : `:${user}`;
    const url = new URL(`https://${creds}@example.com/api`);
    expect(validateExternalRewriteTarget(url).ok).toBe(false);
  },
);

it.prop([ipv4Tuple, policyArb])(
  "validateExternalRewriteTarget agrees with isAddressAllowed for both IPv4 and IPv4-mapped IPv6 URL literals",
  ([a, b, c, d], policy) => {
    const ip = `${a}.${b}.${c}.${d}`;
    const expected = isAddressAllowed(ip, policy);
    const v4Url = new URL(`http://${ip}/test`);
    const v6Url = new URL(`http://[::ffff:${ip}]/test`);
    expect(validateExternalRewriteTarget(v4Url, policy).ok).toBe(expected);
    expect(validateExternalRewriteTarget(v6Url, policy).ok).toBe(expected);
  },
);
