import { expect, it } from "vitest";
import { taggedSeedAgeExpired } from "../../../src/pool-server/valkey-cache/seed-age.js";
import {
  MAX_CLOCK_SKEW_MS,
  TAG_MANIFEST_TTL_SECONDS,
} from "../../../src/pool-server/valkey-cache/tag-manifest.js";

it("withholds tagged build artifacts once their invalidation history can expire", () => {
  const maxAge = TAG_MANIFEST_TTL_SECONDS * 1000;
  expect(taggedSeedAgeExpired(["product"], 1000, 1000 + maxAge - 1)).toBe(false);
  expect(taggedSeedAgeExpired(["product"], 1000, 1000 + maxAge)).toBe(true);
  expect(taggedSeedAgeExpired(["product"], Number.NaN, 2000)).toBe(true);
  // Tolerates normal build-host/pod NTP skew up to MAX_CLOCK_SKEW_MS, rejects far-future stamps.
  expect(taggedSeedAgeExpired(["product"], 2000 + MAX_CLOCK_SKEW_MS, 2000)).toBe(false);
  expect(taggedSeedAgeExpired(["product"], 2000 + MAX_CLOCK_SKEW_MS + 1, 2000)).toBe(true);
  expect(taggedSeedAgeExpired([], 1000, 1000 + maxAge)).toBe(false);
});
