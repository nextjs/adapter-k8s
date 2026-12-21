import { MAX_CLOCK_SKEW_MS, TAG_MANIFEST_TTL_SECONDS } from "./tag-manifest.js";

/**
 * A tag event can disappear after the manifest's retention window. Once the baked
 * artifact is that old, an empty tag lookup no longer proves that it is current.
 * Missing or far-future build timestamps (beyond normal build-host/pod NTP skew)
 * are also inconclusive.
 */
export function taggedSeedAgeExpired(
  tags: readonly string[],
  builtAtMs: number,
  nowMs: number,
): boolean {
  if (tags.length === 0) return false;
  return (
    !Number.isFinite(builtAtMs) ||
    !Number.isFinite(nowMs) ||
    builtAtMs > nowMs + MAX_CLOCK_SKEW_MS ||
    nowMs - builtAtMs >= TAG_MANIFEST_TTL_SECONDS * 1000
  );
}
