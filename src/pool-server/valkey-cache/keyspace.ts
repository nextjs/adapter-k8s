export interface CacheScope {
  namespace: string;
  releaseName: string;
}

// Generated pools receive both values, including retained pods. Bare pool servers without a
// Kubernetes namespace keep their standalone, build-local keyspace. The Next cache-handler
// bundle runs in a separate module graph and must derive exactly the same identity.
export function poolCacheScope(): CacheScope | undefined {
  const namespace = process.env.NAMESPACE;
  if (namespace === undefined) return undefined;
  return { namespace, releaseName: process.env.RELEASE_NAME ?? "" };
}

export function cacheKeys(buildId: string, scope?: CacheScope) {
  assertSafeBuildId(buildId);
  if (!scope) {
    const prefix = `k8s:${buildId}:`;
    return { prefix, tagsKey: prefix + "tags" };
  }
  // Keep this bundle safe to evaluate in EdgeRuntime. The chart validators import node:net.
  const { namespace, releaseName } = scope;
  if (
    typeof namespace !== "string" ||
    typeof releaseName !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(namespace) ||
    !/^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/.test(releaseName)
  ) {
    throw new Error("[valkey-cache] invalid Kubernetes cache namespace or release name");
  }
  // A standby action can mutate data while its successor serves traffic. Share events in
  // both directions even across scale-to-zero, but never share bodies or version buckets.
  // A separate root avoids reusing pre-migration bodies without their original watermarks.
  const base = `k8s-v2:${namespace}:${releaseName}:`;
  return { prefix: base + buildId + ":", tagsKey: base + "tags" };
}

/**
 * N82: `buildId` namespaces cached bodies (`k8s:<buildId>:…`), so it must not contain
 * the separator. `NEXT_BUILD_ID` was trusted verbatim at the point of consumption: a `:` in it
 * would let one build's `k8s:a:tags` key alias another's `k8s:a:tags` — e.g. buildId `a:entry`
 * makes `k8s:a:entry:tags` collide with build `a`'s entry key for cacheKey `tags`, so one build
 * reads another build's bytes. AGENTS.md requires validating operator/build-controlled values AT
 * the point of consumption even when they were validated upstream (the adapter's `modifyConfig`
 * generates a hashed, safe id — this is the second gate). Failing closed here is deliberate: the
 * alternative is silently serving another build's cached pages.
 */
const SAFE_BUILD_ID = /^[A-Za-z0-9_.-]{1,128}$/;
export function assertSafeBuildId(buildId: string): void {
  if (typeof buildId !== "string" || !SAFE_BUILD_ID.test(buildId)) {
    throw new Error(
      "[valkey-cache] refusing to use an unsafe build id for the cache keyspace: it must match " +
        "/^[A-Za-z0-9_.-]{1,128}$/ (a `:` would let one build's keys alias another's)",
    );
  }
}
