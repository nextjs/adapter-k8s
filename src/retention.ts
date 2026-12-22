import { createHmac, timingSafeEqual } from "node:crypto";
import { open } from "node:fs/promises";

export const RETENTION_MAX_BYTES = 800_000;

export async function readBoundedUtf8(filePath: string, maxBytes: number): Promise<string | null> {
  const handle = await open(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1));
    while (total <= maxBytes) {
      const remaining = maxBytes + 1 - total;
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining), null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close();
  }
}
export interface BuildInventory {
  buildId: string;
  deploymentId: string;
  defaultPool: string;
  pools: string[];
  gracePeriodSeconds: number;
  responseHeadTimeoutMs?: number;
  assets: string[];
  actions: string[];
}
export interface RetainedBuild extends BuildInventory {
  origin: string;
  expiresAt: number;
}

export function validateInventory(value: unknown): asserts value is BuildInventory {
  const v = value as BuildInventory;
  if (
    !v ||
    typeof v !== "object" ||
    typeof v.buildId !== "string" ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/.test(v.buildId) ||
    typeof v.deploymentId !== "string" ||
    v.deploymentId.length > 256 ||
    typeof v.defaultPool !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(v.defaultPool) ||
    !Array.isArray(v.pools) ||
    !v.pools.includes(v.defaultPool) ||
    !v.pools.every(
      (p) => typeof p === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p),
    ) ||
    !Number.isInteger(v.gracePeriodSeconds) ||
    v.gracePeriodSeconds < 1 ||
    v.gracePeriodSeconds > 3600 ||
    (v.responseHeadTimeoutMs !== undefined &&
      (!Number.isSafeInteger(v.responseHeadTimeoutMs) ||
        v.responseHeadTimeoutMs < 1 ||
        v.responseHeadTimeoutMs > 86_400_000)) ||
    !Array.isArray(v.assets) ||
    !v.assets.every(
      (p) =>
        typeof p === "string" &&
        p.length < 2048 &&
        /^(?:\/[^?#]*)?\/_next\/static\/immutable\/[^?#]+$/.test(p),
    ) ||
    !Array.isArray(v.actions) ||
    !v.actions.every((p) => typeof p === "string" && /^[a-f0-9]{40,64}$/.test(p))
  ) {
    throw new Error("Invalid retained build inventory");
  }
}

export function inventorySignature(payload: string, secret: string): string {
  return createHmac("sha256", secret)
    .update("retention-inventory:v1\0")
    .update(payload)
    .digest("hex");
}

/** ConfigMap write access must not grant authority to forward cookies or skip middleware. */
export function signRetention(builds: RetainedBuild[], secret: string) {
  const payload = JSON.stringify(builds);
  return {
    payload,
    signature: createHmac("sha256", secret).update("retention:v1\0").update(payload).digest("hex"),
  };
}

interface IndexedRetainedBuild {
  build: RetainedBuild;
  assets: Set<string>;
  actions: Set<string>;
}

export function createRetentionReader(options: {
  file?: string;
  buildId: string;
  secret?: string;
}) {
  let cached: IndexedRetainedBuild[] = [];
  let lastRefreshStart = 0;
  let refreshAt = 0;
  let refreshing: Promise<void> | undefined;
  return async (
    url: URL,
    method: string,
    deploymentId?: string,
    action?: string,
  ): Promise<RetainedBuild | undefined> => {
    const { file, secret } = options;
    if (!file || !secret) return;
    const now = Date.now();
    if ((now >= refreshAt || now < lastRefreshStart) && !refreshing) {
      const startedAt = now;
      let current: Promise<void> | undefined;
      let done = false;
      current = (async () => {
        let next: IndexedRetainedBuild[] = [];
        try {
          const raw = await readBoundedUtf8(file, RETENTION_MAX_BYTES);
          if (raw === null) return;
          const parsed: unknown = JSON.parse(raw);
          if (
            !parsed ||
            typeof parsed !== "object" ||
            Array.isArray(parsed) ||
            !Object.hasOwn(parsed, options.buildId)
          )
            return;
          const record = (parsed as Record<string, { payload?: unknown; signature?: unknown }>)[
            options.buildId
          ];
          if (
            typeof record?.payload !== "string" ||
            typeof record.signature !== "string" ||
            !/^[a-f0-9]{64}$/.test(record.signature)
          )
            return;
          const expected = createHmac("sha256", secret)
            .update("retention:v1\0")
            .update(record.payload)
            .digest();
          if (!timingSafeEqual(expected, Buffer.from(record.signature, "hex"))) return;
          const builds = JSON.parse(record.payload) as RetainedBuild[];
          if (!Array.isArray(builds) || builds.length !== 2) return;
          for (const build of builds) {
            validateInventory(build);
            const origin = new URL(build.origin);
            if (
              origin.protocol !== "http:" ||
              origin.username ||
              origin.password ||
              origin.pathname !== "/" ||
              origin.search ||
              origin.hash ||
              !Number.isSafeInteger(build.expiresAt)
            )
              return;
          }
          if (
            builds.filter((b) => b.buildId === options.buildId).length !== 1 ||
            builds[0]!.buildId === builds[1]!.buildId
          )
            return;
          next = builds.map((build) => ({
            build,
            assets: new Set(build.assets),
            actions: new Set(build.actions),
          }));
        } catch {
          /* Missing or unverifiable state falls back to this build's full routing. */
        } finally {
          // Anchor the 250ms TTL to when the read started (not finished) so a slow read
          // that captured pre-projection bytes can never outlive waitForIndex's 300ms
          // cache-drain allowance, and clear `refreshing` synchronously to avoid any
          // microtask gap after `refreshAt` advances.
          cached = next;
          lastRefreshStart = startedAt;
          refreshAt = startedAt + 250;
          done = true;
          if (refreshing === current) refreshing = undefined;
        }
      })();
      if (!done) refreshing = current;
    }
    await refreshing;
    const checkNow = Date.now();
    // A read can hold old projection bytes beyond the cache-drain allowance.
    // Its caller must obey the same start-anchored TTL as later cache users.
    if (checkNow >= refreshAt || checkNow < lastRefreshStart) return;
    const own = cached.find(
      (entry) => entry.build.buildId === options.buildId && entry.build.expiresAt > checkNow,
    );
    const peer = cached.find(
      (entry) => entry.build.buildId !== options.buildId && entry.build.expiresAt > checkNow,
    );
    if (!own || !peer) return;
    const hint = deploymentId || url.searchParams.get("dpl") || undefined;
    if (hint && own.build.deploymentId && hint === own.build.deploymentId) return;
    if (
      hint &&
      peer.build.deploymentId &&
      hint === peer.build.deploymentId &&
      method === "POST" &&
      action &&
      peer.actions.has(action)
    )
      return peer.build;
    if (
      (method === "GET" || method === "HEAD") &&
      !own.assets.has(url.pathname) &&
      peer.assets.has(url.pathname)
    )
      return peer.build;
    if (method === "POST" && action && !own.actions.has(action) && peer.actions.has(action))
      return peer.build;
    return;
  };
}
