import { describe, it, expect, vi, afterEach } from "vitest";
import dns from "node:dns/promises";
import {
  classifyIpAddress,
  createPinnedLookup,
  DEFAULT_EXTERNAL_REWRITE_POLICY,
  isAddressAllowed,
  isPrivateAddress,
  PUBLIC_ONLY_POLICY,
  validateExternalRewriteTarget,
} from "../../src/pool-server/ssrf.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ssrf address classification & policies", () => {
  it("classifies IPv4 and IPv6 special ranges including AWS IPv6 IMDS and IPv4-mapped forms", () => {
    expect(classifyIpAddress("169.254.169.254")).toBe("metadata");
    expect(classifyIpAddress("169.254.1.1")).toBe("linkLocal");
    expect(classifyIpAddress("fd00:ec2::254")).toBe("metadata");
    expect(classifyIpAddress("[fd00:ec2::254]")).toBe("metadata");
    expect(classifyIpAddress("::ffff:169.254.169.254")).toBe("metadata");
    expect(classifyIpAddress("::ffff:a9fe:a9fe")).toBe("metadata");
    expect(classifyIpAddress("64:ff9b::169.254.169.254")).toBe("metadata");
    expect(classifyIpAddress("fe80::1")).toBe("linkLocal");
    expect(classifyIpAddress("fe90::1")).toBe("linkLocal");
    expect(classifyIpAddress("127.0.0.1")).toBe("loopback");
    expect(classifyIpAddress("::1")).toBe("loopback");
    expect(classifyIpAddress("::ffff:127.0.0.1")).toBe("loopback");
    expect(classifyIpAddress("0.0.0.0")).toBe("unspecified");
    expect(classifyIpAddress("::")).toBe("unspecified");
    expect(classifyIpAddress("10.0.0.1")).toBe("private");
    expect(classifyIpAddress("172.16.0.1")).toBe("private");
    expect(classifyIpAddress("192.168.1.1")).toBe("private");
    expect(classifyIpAddress("100.64.0.1")).toBe("private");
    expect(classifyIpAddress("fc00::1")).toBe("private");
    expect(classifyIpAddress("fd12::1")).toBe("private");
    expect(classifyIpAddress("2001:db8::1")).toBe("reserved");
    expect(classifyIpAddress("93.184.216.34")).toBe("public");
    expect(classifyIpAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe("public");
    expect(classifyIpAddress("::ffff:93.184.216.34")).toBe("public");
    expect(isPrivateAddress("93.184.216.34")).toBe(false);
    expect(isPrivateAddress("fd00:ec2::254")).toBe(true);
  });

  it("enforces Decision #1 default external-rewrite policy vs blockPrivateAddresses vs publicOnly", () => {
    // Metadata, link-local, unspecified, loopback, reserved are blocked by default.
    for (const blocked of [
      "169.254.169.254",
      "169.254.1.2",
      "fd00:ec2::254",
      "fe80::1",
      "127.0.0.1",
      "::1",
      "0.0.0.0",
      "::",
      "2001:db8::1",
    ]) {
      expect(isAddressAllowed(blocked, DEFAULT_EXTERNAL_REWRITE_POLICY)).toBe(false);
      expect(isAddressAllowed(blocked, PUBLIC_ONLY_POLICY)).toBe(false);
    }

    // RFC1918/ULA are allowed by default for external rewrites, blocked when blockPrivateAddresses=true.
    for (const priv of ["10.0.0.5", "172.16.1.2", "192.168.1.2", "fd12::1"]) {
      expect(isAddressAllowed(priv, DEFAULT_EXTERNAL_REWRITE_POLICY)).toBe(true);
      expect(
        isAddressAllowed(priv, { mode: "external-rewrite", blockPrivateAddresses: true }),
      ).toBe(false);
      expect(isAddressAllowed(priv, PUBLIC_ONLY_POLICY)).toBe(false);
    }

    // Loopback requires explicit allowLoopback opt-in, while metadata stays blocked even then.
    expect(isAddressAllowed("127.0.0.1", { mode: "external-rewrite", allowLoopback: true })).toBe(
      true,
    );
    expect(
      isAddressAllowed("169.254.169.254", { mode: "external-rewrite", allowLoopback: true }),
    ).toBe(false);
  });

  it("validates external-rewrite literal targets and strips IPv6 brackets", () => {
    expect(validateExternalRewriteTarget(new URL("http://169.254.169.254/latest")).ok).toBe(false);
    expect(validateExternalRewriteTarget(new URL("http://[fd00:ec2::254]/")).ok).toBe(false);
    expect(validateExternalRewriteTarget(new URL("http://[::1]:3000/")).ok).toBe(false);
    expect(validateExternalRewriteTarget(new URL("http://127.0.0.1:3000/")).ok).toBe(false);
    expect(validateExternalRewriteTarget(new URL("file:///etc/passwd")).ok).toBe(false);
    expect(validateExternalRewriteTarget(new URL("https://user:pass@example.com/")).ok).toBe(false);

    const pubV6 = validateExternalRewriteTarget(
      new URL("https://[2606:2800:220:1:248:1893:25c8:1946]/path"),
    );
    expect(pubV6).toEqual({ ok: true, hostname: "2606:2800:220:1:248:1893:25c8:1946" });

    expect(validateExternalRewriteTarget(new URL("http://10.0.0.5/api")).ok).toBe(true);
    expect(
      validateExternalRewriteTarget(new URL("http://10.0.0.5/api"), {
        mode: "external-rewrite",
        blockPrivateAddresses: true,
      }).ok,
    ).toBe(false);
  });

  it("enforces policy and options.family in createPinnedLookup (blocking DNS rebinding)", async () => {
    vi.spyOn(dns, "lookup").mockResolvedValue([
      { address: "169.254.169.254", family: 4 },
      { address: "fd00:ec2::254", family: 6 },
    ] as any);

    const lookup = createPinnedLookup(DEFAULT_EXTERNAL_REWRITE_POLICY);
    await expect(
      new Promise((resolve, reject) =>
        lookup("rebind.example", {}, (err, addr) => (err ? reject(err) : resolve(addr))),
      ),
    ).rejects.toThrow(/blocked address/);

    // Filters by requested family and drops disallowed entries.
    vi.mocked(dns.lookup).mockResolvedValue([
      { address: "169.254.169.254", family: 4 },
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ] as any);

    const v6 = await new Promise<{ addr: unknown; family?: number | undefined }>(
      (resolve, reject) =>
        lookup("dual.example", { family: 6 }, (err, addr, family) =>
          err ? reject(err) : resolve({ addr, family }),
        ),
    );
    expect(v6).toEqual({ addr: "2606:2800:220:1:248:1893:25c8:1946", family: 6 });

    const allV4 = await new Promise((resolve, reject) =>
      lookup("dual.example", { family: 4, all: true }, (err, addrs) =>
        err ? reject(err) : resolve(addrs),
      ),
    );
    expect(allV4).toEqual([{ address: "93.184.216.34", family: 4 }]);

    const stringV6 = await new Promise<{ addr: unknown; family?: number | undefined }>(
      (resolve, reject) =>
        lookup("dual.example", { family: "IPv6" as unknown as number }, (err, addr, family) =>
          err ? reject(err) : resolve({ addr, family }),
        ),
    );
    expect(stringV6).toEqual({ addr: "2606:2800:220:1:248:1893:25c8:1946", family: 6 });
  });
});
