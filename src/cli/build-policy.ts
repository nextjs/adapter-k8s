import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  assertSafePoolName,
  assertSafeReplicaCount,
  assertSafeTargetCPU,
} from "../emit/templates/utils.js";

export type PoolScaling = Record<string, { min: number; max: number; targetCPU: number }>;

// Both mounted Job metadata and deploy state can outlive the original chart.
// Copy only the bounded fields that may reach kubectl during a later rollback.
export function validateScaling(raw: unknown, pools: readonly string[]): PoolScaling {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid recorded pool scaling");
  const entries: PoolScaling = Object.create(null);
  for (const pool of pools) {
    assertSafePoolName(pool);
    if (!Object.hasOwn(raw, pool)) throw new Error(`Missing scaling for pool "${pool}"`);
    const policy = (raw as PoolScaling)[pool];
    if (!policy || typeof policy !== "object")
      throw new Error(`Invalid scaling for pool "${pool}"`);
    const { min, max, targetCPU } = policy;
    assertSafeReplicaCount(min, "scaling.min");
    assertSafeReplicaCount(max, "scaling.max");
    assertSafeTargetCPU(targetCPU, "scaling.targetCPU");
    if (min > max || max < 1) throw new Error(`Invalid scaling bounds for pool "${pool}"`);
    entries[pool] = { min, max, targetCPU };
  }
  return entries;
}

export function chartScaling(
  outputDir: string,
  buildId: string,
  pools: readonly string[],
): PoolScaling | undefined {
  const file = path.join(outputDir, "chart", "values.yaml");
  if (!existsSync(file)) return undefined;
  const raw = readFileSync(file, "utf8");
  const values = JSON.parse(raw.slice(raw.indexOf("{")));
  // A failed build can leave a perfectly valid chart for an unrelated build.
  if ((values.build?.id ?? values.global?.image?.tag) !== buildId) return undefined;
  return validateScaling(
    Object.fromEntries(pools.map((pool) => [pool, values.pools?.[pool]?.replicas])),
    pools,
  );
}

export function invalidationRequested(outputDir: string): boolean {
  const file = path.join(outputDir, "cdn-invalidation.json");
  try {
    return !existsSync(file) || JSON.parse(readFileSync(file, "utf8")).invalidateOnDeploy !== false;
  } catch {
    return true; // A missing or malformed sidecar never opts out of a purge.
  }
}
