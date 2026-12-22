# Configuration reference

Reference for `createK8sAdapter` options and build/deploy environment variables. For `target: defineTarget(...)`, see [docs/targets.md](./targets.md).

## Pool decomposition

Split routes across independently scaling pools:

```js
pools: {
  ssr:   { routes: ["appPages"], scaling: { min: 2, max: 20, targetCPU: 70 } },
  api:   { routes: ["appRoutes", "pagesApi"], scaling: { min: 2, max: 10, targetCPU: 60 } },
  heavy: { routes: ["/api/generate-report", "/api/export/*"], scaling: { min: 1, max: 5, targetCPU: 50 } },
},
```

Routes match by output type (`appPages`, `appRoutes`, `pages`, `pagesApi`) or by glob over the build-time route template pathname, first-match-wins in config order. Next.js dynamic segments are matched literally (`/blog/[slug]`, `/[locale]/lab/**`, and interception-prefixed segments like `(.)[user]`, `(..)[...slug]`, `(...)[[...slug]]`, `(..)(..)[slug]`). Standard glob syntax works everywhere else (such as `/api/v[12]/**`).

Additional per-pool options:

- `resources`: Container requests and limits (`cpu`, `memory`, `cpuLimit`, `memoryLimit`).
- `timeout`: Time-to-response-headers budget in seconds. Streaming after headers is unbounded by this setting.
- `env` / `envFrom`: Merged over or appended after top-level environment maps (see below).

`defaultPool` names the pool backing the stable portable origin; it defaults to the first declared pool.

## Next.js compatibility testing

Set `ADAPTER_K8S_ALLOW_UNSUPPORTED_NEXT=1` (exact value `1`) to downgrade Next.js version-guard errors (including the minimum-version check) to warnings. Other build and runtime validations still run, and npm peer dependency constraints still apply.

Because this override is not persisted into build artifacts, set it both where `next build` runs and in pool containers (via `env: { ADAPTER_K8S_ALLOW_UNSUPPORTED_NEXT: "1" }`) when testing unsupported versions.

## Environment variables

`.env` files are never copied into container images. Supply runtime environment variables in `adapter.config.mjs`:

```js
export default createK8sAdapter({
  env: {
    API_URL: "https://api.example.com", // literal
    API_KEY: { secret: "app-secrets", key: "api-key" }, // -> secretKeyRef
    FLAGS: { configMap: "app-config", key: "flags" }, // -> configMapKeyRef
  },
  envFrom: [{ secret: "app-secrets" }, { configMap: "app-config", prefix: "CFG_" }],

  pools: {
    // Merged over top-level env.
    worker: { routes: ["pagesApi"], env: { TIER: "worker" } },
  },
});
```

You manage the referenced Secrets and ConfigMaps. Prefer references over literals: `adapter.config.mjs` is typically committed to git, and changing a literal requires a rebuild whereas updating a referenced Secret only requires a pod restart.

Precedence matches Next.js and Kubernetes: the pool server calls `loadEnvConfig` without overwriting existing variables, individual `env` entries override `envFrom`, and per-pool `envFrom` entries are appended after top-level entries (later sources win).

**Do not put `NEXT_PUBLIC_*` variables here.** They are inlined into client bundles during `next build`, so container env values never reach the browser. Validation rejects them; set them in `.env.production` or the build environment instead.

Adapter-managed variable names are reserved and rejected: `NODE_ENV`, `NEXT_BUILD_ID`, `POOL_NAME`, `RELEASE_NAME`, `PORT`, `CONFIG_DIR`, `HEALTH_PORT`, `NAMESPACE`, `BAKED_CONFIG_DIR`, `TLS_CERT_FILE`, `TLS_KEY_FILE`, `ROUTING_DRAIN_DELAY_MS`, `ROUTING_FAIL_OPEN`, `ROUTING_TRANSPORT`, `ROUTING_REQUEST_TIMEOUT_MS`, `ADAPTER_K8S_PROVIDER_NAME`, `ADAPTER_K8S_LISTEN_HOST`, `ADAPTER_K8S_MIDDLE_CACHE`, `ADAPTER_K8S_RETENTION_FILE`, `ADAPTER_K8S_EXTERNAL_REWRITE_ALLOW_LOOPBACK`, `INTERNAL_HEADER_SECRET`, `VALKEY_URL`, `VALKEY_AUTH`, `VALKEY_CA_CERT`, and `NEXT_DEPLOYMENT_ID` (when `deploymentId` is set in `next.config` or supplied by `retention`).

## Distributed cache (cache components & PPR)

Next's default `use cache` store is per-process, so multiple replicas cache independently and `revalidateTag` only affects the pod that ran it. Configure a shared Valkey/Redis store to share cache entries and revalidation across replicas.

Enable `cacheComponents: true` in `next.config`, then configure `cache`:

```js
cache: {
  enabled: true,
  provider: "valkey", // "valkey" | "redis" (wire-compatible)
  memorystore: {      // managed (GKE): provisioned on deploy
    region: "us-central1",
    sizeGb: 1,
    tier: "BASIC",
  },
  // Or bring your own:
  // url: "redis://my-valkey.internal:6379",
  // password: process.env.VALKEY_PASSWORD,
},
```

- Managed Memorystore instances enable AUTH and TLS by default and connect over `rediss://` via a generated Secret. Do not share one cache instance across unrelated tenants—key prefixes provide no access control. See [SECURITY.md](../SECURITY.md#cache-security) for the `auth` tri-state.
- Never commit a literal `cache.password` in `adapter.config.mjs`; source it from the deploy environment.
- Cross-replica PPR-shell and ISR revalidation requires Node middleware (`proxy.ts`). Apps using edge `middleware.ts` retain shared `use cache` but fall back to per-replica shell/ISR revalidation.
- Store failures degrade to cache misses rather than taking the application down.

Managed cache provisioning is currently provided only by `gkeCluster()` (and legacy `provider.gke`). With `target: defineTarget(...)`, enabling `cache` without `cache.url` requests managed provisioning and fails the build if no target component provides it (`kubernetesCluster()` requires `cache.url` or `cache.enabled: false`).

**Switching off managed cache:** Moving from managed Memorystore to `cache.url` or disabling `cache` deletes the old Memorystore instance only after the new build passes readiness, cuts over, and commits state. The CLI checks the outgoing build's retained composition-plan digest and matches its project/region against local state before deleting; if verification fails, the instance is left in place with a billing warning. Legacy builds lacking a composition plan must first be rebuilt and deployed with managed cache enabled (matching the existing instance settings, including `auth: false` for pre-AUTH instances) before switching off in the next deploy.

**Instance reuse and coordination:** An existing Memorystore instance is reused only when size, tier, VPC network, connect mode, and AUTH/TLS settings match. The `<release>-cache-operation` ConfigMap serializes provisioning and cleanup. Before creation, `deploy` records the project and region in `<release>-cache-identity` and a local pending marker. See [managed cache recovery](lifecycle.md#managed-cache-recovery) after an interrupted operation. Do not hand-edit partial cache coordinates in `infrastructure.json`. Changing the managed-cache project or region in place is rejected; destroy and recreate explicitly.

### Cache tags across deployments

Pool pods share tag invalidations across builds that use the same Kubernetes namespace,
Helm release name and Valkey database. Cached page bodies and `use cache` values stay
private to each build. For example, if the active build expires a product tag, rolling
back to the previous build requires that build to regenerate the tagged page. A mutation
handled by a retained build also invalidates the active build's tag. Use consistent tags
for shared data across versions.

The handlers use a release-wide counter to order writes and invalidations even when
they share a millisecond. If the counter changes during a prepared pool request, the
request can still return its result, but Valkey rejects its late cache writes. This
can also cause a cache miss when the changed tag was unrelated to the request.

Both builds must run the updated cache handlers and chart. The first upgrade starts with
cold runtime entries. An older rollback image still uses its own tag history. Changing
the cache endpoint or the release identity also separates invalidations. Independent
clusters sharing a database should use distinct namespace and release combinations.

The shared tag history uses a 30-day retention window. Once a tagged build artifact
reaches that age, the pool withholds it even if the tag history is empty. The age
comes from the routing manifest's build timestamp (`builtAt`, derived from
`SOURCE_DATE_EPOCH` when set or `<distDir>/BUILD_ID` mtime, with a 60-second tolerance
for build-host clock skew; when no manifest timestamp is passed to the incremental cache
handler, it falls back to the seed file's mtime). A missing, far-future, or >30-day-old
`SOURCE_DATE_EPOCH` build timestamp also withholds tagged build artifacts immediately.
Runtime entries remain usable. A route that cannot regenerate, including
some handlerless or `dynamicParams: false` routes, can return 404 or 500 until a new
build replaces its aged artifact. Deploy a fresh build within 30 days for such routes.
Losing Valkey data before that age still loses invalidation history and requires a
rebuild to restore freshness guarantees.

Within the window a matching event can also suppress a newer build's baked page,
since the build machine and Valkey clocks may differ. Runtime entries use Valkey time. The expiry index requires
`ZADD`, `ZRANGEBYSCORE`, `ZREM` and `HDEL` in the tag update script.

### Dragonfly

[Dragonfly](https://www.dragonflydb.io/) works as a `valkey`/`redis` backend (verified live on v1.40.1 before the release-wide expiry index was added, covering `GET`/`SET EX`/`SET NX EX`, hashes, `MULTI`/`EXEC`, binary payloads up to the 16 MiB cap, the tag-manifest Lua script with `TIME` and `cjson`, 1-year TTLs, and `requirepass` AUTH).

Operational notes:

- **Thread-coupled memory:** Dragonfly requires `--maxmemory >= 256MiB * proactor_threads`. Pin both flags (for example `--proactor_threads=2 --maxmemory=512mb` with a 768Mi container limit).
- **Cold restarts:** Without persistence enabled, a Dragonfly restart empties the cache. Pods degrade to misses and open a circuit breaker on store errors, then repopulate on subsequent requests. Enable snapshotting if cold re-renders are a concern.
- **Disable cluster mode:** Do not pass `--cluster_mode`; the adapter's RESP2 client targets a single endpoint without `MOVED`/`ASK` redirects.
- **Credentials:** Keep passwords out of `cache.url` in committed configs; supply them via the generated Secret / `VALKEY_AUTH` path.

## Container strategy

```js
containerStrategy: "traced-assets",  // default: per-pool minimal images
// containerStrategy: "shared-image", // single image for all pools
```

## Container runtimes and platforms

`deploy` probes `docker`, `podman`, then `nerdctl` (override with `ADAPTER_K8S_CONTAINER_CLI`). Builds target `linux/amd64` by default; export `ADAPTER_K8S_TARGET_PLATFORM=linux/arm64` during both `next build` and `deploy` for ARM64 clusters. The platform is baked into build metadata, used for Sharp native packages and image builds, and enforced via a pod `kubernetes.io/arch` node selector. Changing the platform after `--skip-build` is rejected.

Only Sharp is cross-targeted automatically. Foreign ELF, Mach-O, PE, Prisma engines (including `linux-musl` Prisma engines, since the emitted image uses Debian/glibc), and `.node` addons fail the build. Install and build apps with other native dependencies on a matching Linux architecture. Builds produce single-platform images, not multi-architecture indexes.

For `nerdctl` BuildKit socket setup and `podman` digest behavior, see [docs/ci-cd.md](./ci-cd.md#container-runtimes).

## Build-time kill-switches

Set these in the environment running `next build` (or `adapter-k8s deploy`) to override adapter defaults for a single build without modifying `next.config`. Each overrides an explicit `true` in `next.config` as well.

| Variable                                    | Effect when set to `1`                                                                                                                        |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `ADAPTER_K8S_DISABLE_IMMUTABLE_ASSETS`      | Forces `supportsImmutableAssets: false` so static assets are not emitted under `/_next/static/immutable/`.                                    |
| `ADAPTER_K8S_DISABLE_TURBOPACK_BUILD_CACHE` | Forces `experimental.turbopackFileSystemCacheForBuild: false` for a cold compile ignoring `<distDir>/cache`. See [docs/ci-cd.md](./ci-cd.md). |
| `ADAPTER_K8S_KEEP_RUNTIME_SOURCE_MAPS`      | Retains generated server and Next runtime `.map` files in image contexts (omitted by default since Node source maps are off).                 |

## Registry pull auth

When cluster nodes already have ambient pull credentials (such as GKE nodes with Artifact Registry access, EKS with an ECR instance role, or node-level kubelet registry config), no adapter setting is required.

For private registries without node-level credentials, set top-level `imagePullSecrets`:

```js
imagePullSecrets: ["docker-regcred"],
```

The names are rendered into every emitted pod spec (pool Deployments, routing-service Deployment, and GKE registration Job). You must create the `kubernetes.io/dockerconfigjson` Secret in the application namespace yourself (`adapter-k8s emit` lists them as prerequisites in its bundle README).

## Routing service tuning

Applies to targets with a routing tier (`envoyNativeRouting`, `gkeNativeRouting`):

```js
routingService: {
  scaling: { min: 2, max: 10, targetCPU: 70 },
  resources: { cpu: "500m", memory: "512Mi", cpuLimit: "1000m", memoryLimit: "512Mi" },
  // Omit requestTimeoutMs to use default handler and callout deadlines.
  failureMode: "auto", // fails closed when app has middleware, open otherwise; "open" | "closed" forces it
},
```

[Build mismatch handling](routing.md#during-promotion-and-rollback) runs automatically. The routing pod watches the committed build ID projected from the deploy-state ConfigMap (falling back to Helm's initial active selector during upgrades from older releases). Keep middleware side effects idempotent.

`requestTimeoutMs` sets the per-request handler budget in milliseconds. When omitted, GKE uses a 4000ms handler budget with a 5s callout deadline (leaving 1s for transport). Setting `requestTimeoutMs` explicitly derives a GKE callout deadline rounded up to whole seconds (minimum 1s), overridable via `provider.gke.serviceExtensions.routeExtension.timeout`. Leave headroom between handler budget and callout deadline. For Envoy native routing, configure the callout deadline with `envoyNativeRouting({ messageTimeoutMs })`.

## Multiple hosts & wildcards

```js
gateway: {
  hosts: [
    { hostname: "app.example.com", tls: { enabled: true, managedCert: true } },
    { hostname: "*.example.com",   tls: { enabled: true, managedCert: true } },
  ],
}
```

Shown in the legacy `provider.gke.gateway` shape; `gatewayApiExposure`, `httpRouteExposure`, and `ingressExposure` accept the same `hosts` array (without `managedCert`).

## Cloud CDN (GKE)

```js
provider: {
  gke: {
    cdn: { enabled: true, bucket: "my-project-nextjs-static" },
    gateway: { /* ... */ },
  },
},
```

Attaches a Cloud CDN filter (`USE_ORIGIN_HEADERS`, negative caching disabled) to the `HTTPRoute` with a cache key covering host, protocol, query string, and Next.js HTML/RSC/prefetch headers.

Mutable cacheable responses include a per-build `Cache-Tag`. When invalidation is enabled (default), `deploy` and `rollback` issue a best-effort tag purge for the outgoing build after cutover and state commit. Content-hashed assets omit the build tag so they survive tag purges (a full path purge still evicts them). For non-GKE CDNs, see [Adding a CDN](routing.md#adding-a-cdn).

## Static NetworkPolicy ranges (`adapter-k8s emit`)

```js
networkPolicy: {
  nodeCidrs: ["10.0.0.0/16"], // node/subnet ranges admitted for kubelet probes under strict policy
  podCidrs: ["10.8.0.0/14"],  // cluster pod ranges for non-strict posture (optional)
},
```

`deploy` discovers these ranges from the cluster automatically. `adapter-k8s emit` makes no cluster contact, so strict NetworkPolicy requires `networkPolicy.nodeCidrs` in config (otherwise `emit` refuses unless `--allow-no-network-policy` is passed). Legacy `provider.generic.nodeCidrs` is mapped automatically if `networkPolicy.nodeCidrs` is unset.

Because static ranges do not track node autoscaling, provide the enclosing node subnet CIDR rather than individual node IPs.

## External rewrite SSRF policy

For middleware or `next.config` rewrites targeting external `http:` / `https:` URLs, the pool validates both IP literals and resolved DNS addresses:

- **Blocked by default:** cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`), unspecified (`0.0.0.0/8`, `::`), reserved/non-global ranges, and loopback (`127.0.0.0/8`, `::1`).
- **Allowed by default:** RFC1918, CGNAT (`100.64.0.0/10`), and IPv6 ULA (`fc00::/7`, excluding `fd00:ec2::254`) so rewrites to cluster-internal Kubernetes Services work.

To block RFC1918/CGNAT/ULA addresses as well:

```js
externalRewrites: {
  blockPrivateAddresses: true,
},
```

For local testing against loopback mock upstreams, set `externalRewrites: { allowLoopback: true }`. Do not enable `allowLoopback` in production.

## Config variants

Set `ADAPTER_K8S_CONFIG=<name>` (for example `ADAPTER_K8S_CONFIG=scaleway npx adapter-k8s deploy`) to select a variant using `adapter.config.<name>.mjs`, `.k8s-adapter/infrastructure.<name>.json`, separate build output, and separate deploy state.

`.k8s-adapter/infrastructure.<name>.json` is required with no fallback to `infrastructure.json`, preventing accidental deploys against the wrong cluster's registry. `adapter.config.<name>.mjs` falls back to `adapter.config.mjs` when absent, so provide a variant config file whenever cluster targets differ.

## Image optimization

Pools serve `/_next/image` through the app's installed Next.js image optimizer using `next.config` settings (`remotePatterns`, `domains`, sizes, qualities, formats, loaders, `unoptimized`). Setting `unoptimized: true` or a custom loader disables this endpoint.

Middleware and rewrites execute before image optimization (including for local source paths covered by middleware). Remote sources must match `images.remotePatterns` or `images.domains` across all redirects; private IPs are blocked unless `images.dangerouslyAllowLocalIP` is enabled.

`images.maximumRedirects` and `images.maximumResponseBody` apply, bounded above by `ADAPTER_K8S_MAX_IMAGE_BYTES` alongside concurrency, memory admission, and fetch deadlines.

Optimized images cache per pod in `<distDir>/cache/images` with a 256 MiB default payload cap (`images.maximumDiskCacheSize`; `0` disables disk caching). Because the generated 1 GiB `/app/.next/cache` `emptyDir` is shared with other Next caches and eviction is asynchronous, leave headroom when raising the budget to avoid Kubernetes pod eviction. Entries are scoped by build ID and report `MISS`, `HIT`, or `STALE` in `x-nextjs-cache`. Source paths covered by middleware skip persistent image caching and return `Cache-Control: no-store`.

To share optimized images across replicas, enable the adapter's Valkey cache and set `images.customCacheHandler` in `next.config`:

```ts
export default {
  images: { customCacheHandler: true },
};
```

When `VALKEY_URL` is present, optimized images store in Valkey (falling back to local disk otherwise). Custom `cacheHandler` implementations are supported if they handle Next's `IMAGE` entry type; failures degrade to misses. Valkey entries are capped at 16 MiB serialized (`ADAPTER_K8S_MAX_CACHE_ENTRY_BYTES`, accounting for base64 overhead); oversized images are served uncached. For external image optimizers, use `images.loader: "custom"` and `images.loaderFile`.

## Middle cache for build assets

Set `middleCache: { enabled: true }` to serve static build and `public/` files from an in-pod Go sidecar. Works with all targets and container strategies. Routing and middleware still run for every request (including cache hits, `HEAD`, and conditional requests); the sidecar serves the resolved file bytes while preserving per-request response headers, cookies, and middleware cache directives. An [upstream CDN](routing.md#adding-a-cdn) must still forward covered routes to the origin.

- **Scope:** `public/` files and build-emitted static assets only (excludes prerenders, ISR/PPR, `/_next/image`, dynamic routes, and external proxies).
- **Limits:** Per pod, up to 64 MiB total, 4,096 files, and 1 MiB per cached file (larger files stream from disk). Up to 64 concurrent file responses; excess requests receive an uncacheable `503`.
- **Resources & ports:** Adds a Go container (`128Mi` request / `256Mi` limit) compiled inside the pool Docker build (the host does not need Go). Port `3000` remains the pod entrypoint; Node moves to loopback `3001` (with Envoy compression enabled, Envoy owns `3000` and middle cache listens on loopback `3002`). Readiness probes traverse the proxies to Node. Local `emulate` serves files directly from Node.

## Response compression

The adapter always sets Next's `compress: false` and runs a per-pod Envoy 1.38.3 sidecar (`100m` CPU / `64Mi` request, `1` CPU / `128Mi` limit, 2 workers) for response compression on every target. Set `compression: { enabled: false }` to omit the sidecar when your ingress handles compression (Next's built-in compression remains disabled).

```mermaid
flowchart LR
  in["Incoming traffic + /readyz"] --> envoy["Envoy Compression Sidecar (:3000, Brotli/Zstd/gzip)"]
  envoy -->|"127.0.0.1:3002 (middleCache on)"| mc["Go Middle Cache (:3002, 64 MiB static/public cache)"]
  mc -->|"127.0.0.1:3001 (always runs routing + middleware)"| node["Node Pool Server (:3001)"]
  envoy -.->|"127.0.0.1:3001 (middleCache off)"| node
```

- Negotiates Brotli, Zstandard, and gzip via `Accept-Encoding` (preferring Brotli on ties) for HTML, RSC, JSON, JS, CSS, XML, SVG, and WebAssembly.
- Skips bodies with known length < 1 KiB, SSE, partial-range responses, already-encoded bodies, and `Cache-Control: no-transform`. Adds `Vary: Accept-Encoding`, preserves cookies and weak ETags, and strips strong ETags when compressing.
- Flushes incremental HTML/RSC chunks for Brotli and gzip. Because Envoy 1.38.3's Zstandard filter does not flush intermediate chunks, Zstandard is skipped when `Content-Length` is absent (sent uncompressed if negotiated, never buffered).
- Preserves target, authority, forwarded headers, and `Accept-Encoding` so dispatch proofs remain valid. With `middleCache` enabled, responses flow Node -> middle cache -> Envoy. Port `3000` stays the pod entrypoint and readiness checks pass through Envoy. Local `emulate` uses the same codecs.

## Previous-build retention

```js
retention: { enabled: true, gracePeriodSeconds: 300 }
```

Disabled by default. When enabled across two consecutive builds, keeps the immediately previous build reachable during `gracePeriodSeconds` (`1`–`3600`, default `300`) so already-open browser tabs can still load previously unrequested `/_next/static/immutable/` chunks and invoke pending Server Actions across deploy and rollback. The adapter supplies a unique `deploymentId` automatically if the app does not configure one.

```mermaid
flowchart LR
  tab["Open Tab (previous build)"] -->|"old immutable chunk or Next-Action"| cur["Current Build Pool (checks signed inventory)"]
  cur -->|"forward without trusted verdict"| prev["Previous Build Standby (1 replica/pool, no HPA)"]
  prev -->|"runs own middleware, Cache-Control: no-store"| cur
  cur --> tab
  cron["Cleanup CronJob (every 1m)"] -.->|"after deadline + 120s: scale to 0"| prev
```

- **Capacity and cleanup:** Retains one standby replica per pool (with its sidecars and without an HPA). After the signed serving deadline (+120s ConfigMap propagation allowance), a CronJob checking once per minute scales standby Deployments to zero while keeping rollback resources intact. Preparation markers carry a 1-hour recovery expiry so an interrupted cutover cannot leave forwarding open indefinitely.
- **Cleanup RBAC and safety:** The cleanup CronJob runs the default-pool image under a dedicated ServiceAccount allowed to read deploy state, list Deployments/Services/HPAs, and patch `deployments/scale` on the parked build (no Secret read or pod-template edit permissions). Scale-down requires matching Deployment UID/resourceVersion, consistent selectors/state, and no owning HPA. Promotion and rollback renew expiry markers before readiness checks so cleanup cannot race a rollback.
- **Forwarding scope:** Matches only build-inventoried `/_next/static/immutable/` paths and Server Action IDs (`Next-Action`). Requests forward to the retained build without a trusted middleware verdict so the old build runs its own middleware, and responses set `Cache-Control: no-store`. Mutable `public/` files, `/_next/image`, ordinary API POSTs, WebSockets, and non-hydrated form submissions are excluded. After expiry or eviction, normal current-build error handling applies; mutations are never automatically retried.
- **Constraints:** Serialize deploys and rollbacks per release. Both builds must enable retention and share identical pool names (a pool topology change disables retention for that cutover and parks the outgoing build at zero). Inventories are capped at 200 KB per build (800 KB signed index). The retained build must remain compatible with shared databases and backing services during the grace window.

## Removed placeholder keys

The former `imageOptimizer`, `skewProtection`, and top-level `routeExtension` keys were never implemented and have been removed from `K8sAdapterConfig`. Validation rejects them with an error. The legacy GKE route-extension timeout remains at `provider.gke.serviceExtensions.routeExtension.timeout`.

## See also

- [Targets](./targets.md) — cluster, exposure, and routing composition
- [Lifecycle](./lifecycle.md) — deploy, rollback, destroy, and doctor behavior
- [CI/CD](./ci-cd.md) — running builds and deploys without the CLI
