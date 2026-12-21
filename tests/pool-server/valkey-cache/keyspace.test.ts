import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheKeys, poolCacheScope } from "../../../src/pool-server/valkey-cache/keyspace.js";

describe("Valkey deployment identity", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("shares only invalidation state across builds of the same release", () => {
    vi.stubEnv("NAMESPACE", "production");
    vi.stubEnv("RELEASE_NAME", "store");
    const blue = cacheKeys("blue", poolCacheScope());
    const green = cacheKeys("green", poolCacheScope());
    expect(blue.tagsKey).toBe(green.tagsKey);
    expect(blue.prefix).not.toBe(green.prefix);
    for (const other of [
      cacheKeys("blue", { namespace: "test", releaseName: "store" }),
      cacheKeys("blue", { namespace: "production", releaseName: "admin" }),
      cacheKeys("blue"),
    ]) {
      expect(other.tagsKey).not.toBe(blue.tagsKey);
      expect(other.prefix).not.toBe(blue.prefix);
    }
  });

  it("keeps standalone pools on their existing keys", () => {
    vi.stubEnv("NAMESPACE", undefined);
    expect(cacheKeys("local", poolCacheScope())).toEqual({
      prefix: "k8s:local:",
      tagsKey: "k8s:local:tags",
    });
  });

  it.each([
    ["qa:prod", "app"],
    ["qa", "app:tags"],
    ["qa", ""],
    ["", "app"],
  ])("rejects malformed scope %s / %s", (namespace, releaseName) => {
    expect(() => cacheKeys("blue", { namespace, releaseName })).toThrow(/invalid Kubernetes/);
  });
});
