# Running Next.js middleware before a CDN hit

Research snapshot, 2026-12-13. This compares the working tree with provider documentation. No new cloud traffic was measured. The architectures below are proposals, not shipped targets.

**Start with a Cloudflare Worker in front of portable GKE, with Cloud CDN off.** First demonstrate a decision on every request for the same cached file. Then test a real middleware bundle. In parallel, the most interesting native alternative is CloudFront with a private EKS decision service. It could keep Node and private dependencies in Kubernetes at the cost of a network round trip on every matched hit.

## What Google actually runs

The [original design](adapter-gke-design-doc.md) assumed a global route callout before lookup. Google's [support matrix and processing order](https://docs.cloud.google.com/service-extensions/docs/lb-extensions-overview) distinguish three different hooks.

| Hook                             | Global external managed Application Load Balancer with Cloud CDN                                       | Consequence                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Edge extension                   | Request headers → Wasm plugin → URL map → edge policy → cache lookup                                   | Can influence routing and cached content on hits.                                                  |
| Route extension                  | Unavailable on this load balancer. Regional external and internal options have different capabilities. | Switching the resource name to LbRouteExtension cannot put the Node service in front of Cloud CDN. |
| Authorization or traffic callout | A fresh hit can finish before either callout. Traffic processing follows backend selection.            | Neither can authorize a fresh hit or supply the key for that lookup.                               |

GKE now documents [GCPEdgeExtension](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/configure-gke-service-extensions). The [edge configuration](https://docs.cloud.google.com/service-extensions/docs/configure-edge-extensions) takes a plugin, with one plugin per chain. [Proxy-Wasm has no outbound calls](https://docs.cloud.google.com/service-extensions/docs/plugins-overview) and [limits](https://docs.cloud.google.com/service-extensions/docs/quotas) include 1 ms execution per request and 16 MiB memory. Test a small, deterministic locale or experiment mapping here. It cannot call the existing router, run arbitrary Node middleware or decorate cached responses per viewer. Check Gateway version, attachment and coexistence with the adapter-managed traffic extension before investing in an emitter.

### What the adapter does today

| [Routing mode](../docs/routing.md) | First Next.js decision when the request reaches us                                                           | What an upstream fresh hit skips |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| Standard / `portableRouting()`     | Origin pool resolves locally and may proxy to another pool                                                   | All pool routing                 |
| `envoyNativeRouting()`             | Envoy Gateway calls the in-cluster routing service. Pool resolution remains the fallback.                    | Envoy and the pools              |
| `gkeNativeRouting()`               | Google calls the TLS routing service on matching origin traffic. The Gateway has already selected a backend. | Traffic extension and pools      |

- [Target registration](../src/target/components.ts), the [import job](../src/emit/templates/route-ext-update-job.ts) and [chain](../src/extension-chain.ts) establish a traffic extension with REQUEST_HEADERS. Automatic failure handling closes on middleware errors. A callout cannot handle a request it never receives. Body-dependent work and some Edge-runtime work stay in the pool.
- The [filter](../src/emit/templates/gcp-http-filter.ts) records the earlier live observation, requires USE_ORIGIN_HEADERS, disables negative caching and keys on Next representation headers, excluding post-lookup dispatch headers. The referenced historical report is absent from this checkout. Reproduce the observation below before changing policy.
- [Pool policy](../src/pool-server/cache-policy.ts) normally forces middleware-covered responses to no-cache or a restrictive equivalent. PPR and unvalidated RSC get no-store. Under [Cloud CDN semantics](https://docs.cloud.google.com/cdn/docs/caching), no-cache permits storage with mandatory revalidation. It does **not** promise zero storage or one middleware execution per viewer. Never force-cache these responses. Test concurrent requests, conditional responses and stale handling separately.
- The [middle cache](../docs/configuration.md#middle-cache-for-build-assets) already runs after routing for build files. It saves file work within a pod. It cannot eliminate the trip to the cluster. Valkey similarly does not control an upstream hit.
- [Cloud CDN configuration](../docs/configuration.md#cloud-cdn-gke) belongs to the legacy GKE provider. The composed routing component alone does not enable it. Existing [build-tag invalidation](../src/cli/cdn-invalidate.ts) targets [Cloud CDN](https://docs.cloud.google.com/cdn/docs/invalidating-cached-content). A third-party cache needs its own rollout and purge integration.

## One external CDN for GKE, EKS or AKS

Keep Kubernetes exposure, routing and the external cache independently selectable. Start with one shared HTTP cache. Disable Cloud CDN, CloudFront or Front Door caching behind the external provider. Keep the cluster's internal caches. Use the existing portable origin first to minimize dependencies. Use Envoy when independent routing scale matters. On GKE a managed Gateway with traffic extension can remain the origin if requests actually traverse that Gateway. A tunnel straight to a Service skips that Gateway and its callout.

### Cloudflare first

```text
viewer → front Worker → deny / redirect / uncached origin fallback
                      → eligible request → cache lookup → hit → viewer-specific headers
                                                       → miss → Kubernetes → shared bytes
```

1. Run a [zone Worker before the CDN cache](https://developers.cloudflare.com/workers/reference/how-the-cache-works/). Use fail-closed [route settings](https://developers.cloudflare.com/workers/platform/limits/), no pass-through on exceptions and no caching of the front Worker's own response. [Static asset bindings](https://developers.cloudflare.com/workers/static-assets/binding/) can serve first unless configured otherwise. Keep every covered path on the Worker.
2. For a public immutable fixture, use a cacheable `fetch` subrequest through a controlled origin route. Preserve the public host and scheme as seen by Next. Verify the exact subrequest key and purge that URL. The Cache API offers explicit control but is local to a data center and lacks tiered caching. Do not assume an internal service binding gives the same CDN behavior.
3. For private connectivity, run redundant [Tunnel connectors](https://developers.cloudflare.com/tunnel/) in each cluster. A [Workers VPC service](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/) can address a private decision endpoint. Test it separately from the cacheable content path. Require an authenticated origin path with no public shortcut around the decision.
4. Compare three places to execute the decision.

| Execution                                                                                                     | Best fit                                        | What to measure                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker isolate                                                                                                | Web API middleware with no private dependencies | Bundle and execute the actual app artifact. [Node compatibility](https://developers.cloudflare.com/workers/configuration/compatibility-flags/) includes partial APIs and stubs. Compare cookies, rewrites, redirects, exceptions and latency with the pool. |
| Worker → [Cloudflare Container](https://developers.cloudflare.com/containers/concepts/architecture/) → Worker | Node dependencies without a VPC requirement     | Run a versioned Node decision endpoint in the container. Measure placement, cold starts, concurrency, instance cost and build overlap. A container call still costs a hop on a hit.                                                                         |
| Worker → private Kubernetes decision endpoint → Worker                                                        | VPC dependencies or maximum runtime reuse       | Reuse the Node resolver behind a bounded HTTP interface. Measure cross-region latency and decision QPS even at 100% content hits. The existing ext_proc listener is not that interface.                                                                     |

### Other external providers

All three can front an authenticated HTTPS Gateway on any of the clusters. Private connectivity, account entitlements and origin identity need separate proof for each provider.

| Provider | Where the decision runs                                                                                                                                                                                                                                                                                                                                          | First experiment and reason to choose it                                                                                                                                                                                                                                                                                                                        |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fastly   | [Compute JavaScript](https://www.fastly.com/documentation/guides/compute/developer-guides/javascript/) before backend fetch through the [readthrough cache](https://www.fastly.com/documentation/guides/concepts/cache/cache-freshness/). For simple policy, [vcl_recv precedes vcl_hash](https://www.fastly.com/documentation/reference/vcl/subroutines/recv/). | Strong second portable candidate for cache control. Test a Web API bundle, explicit pass for dynamic routes, variant key, surrogate-key purge and whether shielding repeats the decision. Avoid running side effects twice.                                                                                                                                     |
| Netlify  | Default [Edge Functions run before cache](https://docs.netlify.com/resources/troubleshooting/request-chain/). Opting the gate into caching can skip it.                                                                                                                                                                                                          | Keep [error handling](https://docs.netlify.com/build/edge-functions/optional-configuration/) on fail. Continue to a [200 proxy rewrite](https://docs.netlify.com/manage/routing/redirects/rewrites-proxies/) to Kubernetes. Verify actual proxy hits, forwarding, streaming, timeout and purge semantics. Attractive for teams already deploying Netlify sites. |
| Akamai   | [EdgeWorkers onClientRequest](https://techdocs.akamai.com/edgeworkers/docs/event-handler-functions) precedes lookup. onOriginRequest cannot cover hits.                                                                                                                                                                                                          | Test property matching, CacheKey manipulation and a synthetic redirect. Retain default [halt on error](https://techdocs.akamai.com/edgeworkers/docs/error-handling). Check resource tier and API compatibility before attempting an app bundle. Best trial with an existing property.                                                                           |

## Native AWS and Azure paths

### EKS with CloudFront

Use an [internal ALB on EKS](https://docs.aws.amazon.com/eks/latest/userguide/auto-configure-alb.html) as a [CloudFront VPC origin](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html) to the portable origin. An internal NLB to Envoy is another candidate subject to VPC origin constraints. Keep gRPC ext_proc inside the cluster. VPC origins exclude gRPC and Lambda@Edge origin triggers.

- Attach a [viewer-request decision](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-cloudfront-trigger-events.html) to every relevant behavior. An origin-request trigger only sees traffic needing the origin. [Changing the URI](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-event-structure.html) does not reselect the behavior or origin. Use minimum TTL zero because [positive minimums override even private and no-store](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cache-key-understand-cache-policy.html). Disable caching entirely for fallback behaviors.
- **Most useful spike** — a CloudFront Function can make [one call per invocation](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-function-restrictions.html) to a configured origin, including a [private VPC origin with a one-second timeout](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/helper-functions-network-calls.html). Use a separate private decision service for header-only requests. Return a bounded verdict, reject timeouts and malformed responses, and count decision calls separately from content fills. A warm hit still depends on EKS availability.
- For self-contained Node logic compare [Lambda@Edge](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-choosing.html) at viewer request. [Restrictions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-at-edge-function-restrictions.html) include numbered versions in us-east-1, no VPC attachment and a 40 KB viewer body exposure limit. Keep body-sensitive routing in Kubernetes.

### AKS with Azure Front Door

Use [Front Door Premium Private Link](https://learn.microsoft.com/en-us/azure/frontdoor/standard-premium/how-to-enable-private-link-internal-load-balancer) → [AKS internal load balancer and Private Link Service](https://learn.microsoft.com/en-us/azure/aks/internal-lb) → Envoy or portable origin. Start with [caching](https://learn.microsoft.com/en-us/azure/frontdoor/front-door-caching) on uncovered immutable assets only.

[Front Door Standard and Premium Edge Actions](https://learn.microsoft.com/en-us/azure/frontdoor/edge-actions) support JavaScript at Client Request before caching. **At the 10 ms limit processing continues without the action.** This disqualifies it as the sole required middleware gate. Use it for optional routing where the default is safe. Keep protected requests uncached with authoritative AKS middleware, or put the Cloudflare design in front of AKS instead. An Azure Function reached as the origin would still miss fresh hits.

## How to prove the design

### A common contract for the experiments

A pre-cache hook alone will not make a middleware-covered response cacheable. The pool still emits restrictive headers. Never override them at the CDN. For the first test, use a separate, synthetic public file origin with no app data. For a real app, require explicit opt-in to a shared representation that the origin can independently identify. Keep the existing pool policy for all normal traffic.

- Start with GET and HEAD for one immutable file. Run the entire eligible routing decision before lookup, including any rewrites that change the selected bytes. Unknown eligibility goes to ordinary uncached routing **before** executing app middleware. A required decision that throws or times out returns an uncacheable error. Do not retry middleware with side effects.
- Separate the viewer decision from the shared bytes. A decision can terminate, continue to a known representation, or require uncached rendering. Apply viewer-specific headers and cookies after retrieval. Never store them with the shared object. If the platform cannot do that, exclude those routes. Avoid replaying middleware on a miss by using a dedicated file handler for the first trial.
- Keep the existing internal dispatch proof and secret inside the cluster. Never accept client-selected routing verdicts. Bind any future handoff to the app, build and resolved representation. If an edge and origin build disagree, never fill one build's key with the other's bytes.
- Key shared content by site, immutable content identity or build, resolved path, meaningful query and finite approved variants. Preserve the visible URL. Before admitting App Router pages prove separation of HTML, RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch, Next-Url and validated _rsc. Do not assume arbitrary Vary support. Keep private data, Server Actions, body-dependent requests, PPR, ISR and image optimization out of the first trial.
- Version policy and content together. Stage the new origin and decision bundle, verify readiness, switch traffic, confirm convergence, then retire the old revision. Roll back both together. A newly protected URL needs the new gate everywhere before relying on it. Purge old entries and test delayed propagation. A changed key alone cannot fix an old decision still serving hits.

### Ordered trials and exit criteria

1. **Reproduce Google ordering.** On an isolated test hostname, use one cacheable public fixture, a matching traffic extension and a fixed key. Log a request identifier at the extension and count file reads at the origin. Warm until CDN logs confirm fresh hits. Repeat from the same location with a test-only redirect condition excluded from the key. Expect a fresh hit to keep serving the file without a traffic call. Repeat cold and expect the redirect. Then add an edge plugin selecting two public variants and prove selection on warm requests using plugin logs and distinct bytes. Separately enable normal adapter middleware and confirm no unrevalidated reuse. A missing callout alone could mean a CEL mismatch.
2. **Cloudflare on GKE.** Use the same fixture behind the Worker. Warm variant A, alternate A, redirect, B and A, then issue HEAD and conditional GET. For each eligible request require a current decision, correct status, bytes and viewer headers. For a verified fresh hit require zero content-origin reads. Confirm separate fills for A and B. Repeat with a real fixture's middleware against the portable baseline before trying Containers or remote decisions.
3. **EKS and AKS.** Repeat the matrix with the CloudFront private call and record the fraction approaching one second. On Front Door use only public synthetic content to demonstrate the timeout default. Repeat with the same Worker on both clusters to isolate origin effects from CDN differences. Then run Fastly, Netlify and Akamai against the same origin and fixture.
4. **Failure and rollout gates.** Exercise decision errors, cold starts, concurrent fills, expired entries, unavailable origins, purge delay, promotion and rollback with changed matchers. Require no protected bytes without a successful current decision, no cross-viewer state and no mixed-build fills. Compare each case to the same request through portable routing. Preserve stream timing and cancellation for uncached responses.

Record provider configuration, build, region, cache status, decision count, content reads, response digest and p50/p95/p99 time to first byte for cold, warm and bypass traffic. Use synthetic IDs and omit credentials and cookies. Report cost per million requests including decision invocations, container time, tunnel or load balancer costs and origin egress. For N eligible requests and hit ratio H, expect N decisions and roughly N × (1 − H) content fills without coalescing or revalidation. Remote decisions still generate N regional calls. Compare with today's in-pod middle cache before committing to a provider.

## Go changes the deployment unit

**Revised first experiment** — keep Cloudflare in front of GKE, but test the emitted Go proxy in a Cloudflare Container alongside the Worker-only baseline. The proxy binary already exists. A complete Go resolver would remove a different dependency. Treat these as independent capabilities.

### What ran locally

On 2026-12-13 a disposable App Router project used installed Next.js 16.5.1, Linux x64, Go 1.25.14, Turbopack, `experimental.goRoutes: true` and a recording adapter. This exercised Next's output contract independently of adapter-k8s. No CDN or cluster was involved.

| Adapter output                  | Observed artifact                                  | Direct HTTP result                                                                                                                               |
| ------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| MIDDLEWARE for proxy.go         | One 8,042,190-byte native executable               | Continue returned 200 with X-Middleware-Next set to 1. Rewriting /alias to /hello returned 200 with X-Middleware-Rewrite set to an absolute URL. |
| APP_ROUTE for /hello and /world | Both referenced the same 8,031,499-byte executable | Each returned its own body when selected with x-matched-path. An unselected request returned 404.                                                |

Both started from empty working directories with no arguments and only PORT in the environment. Neither needed Node, a Go installation at runtime or extra assets in this fixture. Preserve any declared assets and executable mode in real builds. Sizes are fixture observations, not limits. Build for the deployment OS and architecture. The two artifacts are separate, even in a single app.

To reproduce, use a Go module, two app directories each exporting a GET function that writes its route name, and the following proxy. Record filePath, pathname, runtime and assets for each output in onBuildComplete. Start each distinct executable once on a separate port in an isolated test environment.

```go
package proxy

import (
    "net/http"
    "nextjs.org/go/proxy"
)

func Proxy(w http.ResponseWriter, r *http.Request) {
    w.Header().Set("X-Fixture", "go")
    if r.URL.Path == "/alias" {
        proxy.Rewrite(w, "/hello")
        return
    }
    proxy.Next(w)
}
```

A relative rewrite resolved to the loopback address by default. Setting Host to app.example.test gave http://app.example.test/hello. Adding X-Forwarded-Proto set to https produced https://app.example.test/hello, even with a different X-Forwarded-Host. The gateway must reconstruct the canonical public authority and scheme from trusted configuration. Verify actual host handling across a Container binding before treating a rewrite as same-origin.

See the upstream [Go proxy implementation](https://github.com/vercel/next.js/pull/101464), [adapter output changes](https://github.com/vercel/next.js/pull/102743) and [16.5 invocation contract](https://github.com/vercel/next.js/blob/v16.5.1/docs/01-app/03-api-reference/07-adapters/08-invoking-entrypoints.mdx).

### Three independent responsibilities

1. **Proxy execution** runs application code and returns a continuation, rewrite, redirect or final response. The HTTP 200 in the fixture is a control message. Caching it as the page would return an empty body. The proxy does not decide when its matcher applies or resolve the rest of the route graph.
2. **Route resolution** orders configured headers, redirects, matcher evaluation, proxy invocation, rewrites and output selection. The public [Switchyard Go package](https://github.com/vercel/next.js/blob/canary/packages/next/src/server/switchyard/routing/table.go) separates decisions from transport, a promising interface. Its current [Decide](https://github.com/vercel/next.js/blob/canary/packages/next/src/server/switchyard/routing/decide.go) chooses a direct Go route or Node. The [table builder](https://github.com/vercel/next.js/blob/v16.5.1/packages/next/src/server/lib/switchyard-route-table.ts) disables direct routing for apps with proxies, configured headers, redirects, rewrites, i18n or instrumentation. A full Go equivalent of @next/routing remains a future assumption.
3. **Route execution** runs the selected handler after routing. Use the resolved route pattern for x-matched-path and the final destination URL for parameters. Keep this internal selection under adapter control. Deduplicate the binary per build and pool, preserving per-pool isolation. An API handler running in Go does not move middleware before cache lookup.

### How to integrate incrementally

- **First implement the proxy boundary once.** Both [pool resolution](../src/pool-server/resolve.ts) and the [routing service](../src/routing-service/handler.ts) invoke middleware inside the resolver. Their startup paths currently assume Edge or JavaScript. Introduce a Go HTTP invoker at the same callback, retain @next/routing and share response translation. Run a supervised, build-specific process with readiness, bounded concurrency, cancellation and draining. No process per request. Test nil versus empty header replacement, duplicate cookies, final responses, redirects, streaming and body replay against next start. Keep the pool path available during promotion and rollback. Do not silently omit a failed proxy.
- **Then split execution from location.** A Worker can invoke the proxy in a [Cloudflare Container](https://developers.cloudflare.com/containers/get-started/) before a cacheable fetch. For a narrow fixture let the Worker own an explicit matcher and known file mapping. For general apps keep the entire decision together, initially with the JS resolver and Go worker in one deployment. Avoid a remote call per routing phase. For private dependencies place the same service behind Tunnel or the CloudFront VPC call. Return a small verdict to CloudFront, keeping body and streaming cases on the ordinary uncached path.
- **When a full Go resolver exists**, give it the same versioned routing inputs and compare decisions to [real @next/routing](../tests/pool-server/resolve-real-routing.test.ts). Check output identity, query, request mutations, cookies, rewrites, redirects, middleware count and fallback before switching traffic. Run a Go HTTP or ext_proc host plus the emitted proxy as two processes. A genuinely single executable needs an upstream linkable proxy API or combined build target. The current executable alone cannot be imported as a Go library. Preserve all three routing modes and change the resolver independently.
- **Consider moving the middle cache behind that Go resolver** for local file hits without entering Node. Keep the existing [sidecar](../docs/configuration.md#middle-cache-for-build-assets) limited to file bytes until the new path can apply per-request headers and safely defer unsupported requests before side effects. Measure the incremental benefit before combining processes.

### Where Go moves the provider rankings

| Target                 | Native executable today                                                                         | If upstream exposes portable Go source or a library                                                                                                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare             | Worker calls a Container or private service. Measure warm and cold calls per hit.               | Compare [Worker Wasm](https://developers.cloudflare.com/workers/languages/) with the container, including module size, startup, memory and host imports.                                                                                              |
| Fastly                 | Keep the binary at the origin or decision endpoint.                                             | **First Wasm port to try.** [Fastly's Go SDK](https://www.fastly.com/documentation/guides/compute/developer-guides/go/) supports standard Go and TinyGo. Adapt the handler to its request and cache APIs.                                             |
| Google                 | Native Go behind the existing traffic callout is still post-cache.                              | [Go Proxy-Wasm tooling](https://docs.cloud.google.com/service-extensions/docs/prepare-plugin-code) makes a small pure decision worth testing. Measure against the 1 ms and 16 MiB limits. A file size below 16 MiB says nothing about runtime memory. |
| AWS                    | A private EKS Go service fits the CloudFront Function call. The one-second limit still applies. | Reassess only with a compatible viewer runtime. A regional Go function used as an ordinary origin still misses hits.                                                                                                                                  |
| Azure, Netlify, Akamai | Keep Go behind a supported request hook or in the cluster.                                      | Require evidence of a compatible host and failure policy before selecting a port. Azure's timeout behavior remains decisive.                                                                                                                          |

[Go's Wasm exports](https://go.dev/blog/wasmexport) require a separate build and compatible host interface. A native Linux HTTP executable cannot be uploaded as a Wasm plugin. Benchmark identical fixtures across Node, Go over local HTTP, remote Go and any Wasm port. Record decision latency separately from container startup, content fetch and the number of regional trips per hit.

## Do we need a Rust/Wasm resolver?

Use the upstream JavaScript resolver as the first Worker baseline. Evaluate Rust for hosts without JavaScript, for reuse across native and Wasm deployments, or if profiling identifies a meaningful routing cost. A language change alone cannot move a post-cache callout or execute arbitrary application middleware.

### Measured scope at Next.js 16.5.1

The [upstream package](https://github.com/vercel/next.js/tree/v16.5.1/packages/next-routing/src) contains 2,315 TypeScript lines across eight files including comments and types, excluding tests. The split is 1,335 lines for resolution, 269 for locales, 232 for middleware response conversion, 164 for conditions, 108 for destinations, 67 for Next data URLs and 140 for types and exports. The installed bundle is 20,767 bytes. The route graph, pathnames, app code and adapter-specific behavior are additional.

A local esbuild browser bundle measured 16,632 bytes (5,375 gzip). The published wrapper references __dirname at initialization. The first run failed without it. Defining that constant for this isolated bundle sufficed.

```sh
node_modules/.bin/esbuild node_modules/@next/routing/dist/index.js \
  --bundle --platform=browser --format=iife --global-name=Router \
  --define:__dirname='""' --minify --outfile=/tmp/next-routing-browser.js
```

In a local Node VM with web globals and no Node globals exposed to the resolver, a synthetic two-path graph used resolveRoutes and responseToMiddlewareResult with the real Go proxy above over HTTP. The harness forwarded the selected target to the shared Go route executable. /hello and /world continued, /alias rewrote to /hello, each called the proxy once, and all returned the expected body and preserved the proxy header in the routing result. This checks the callback boundary only. It does not validate workerd, a production manifest, CDN hits or full adapter parity.

### What a Rust implementation would need

- **Rule compatibility.** The graph contains JavaScript regex strings. Even ordinary [fixture matchers](../tests/manifest.test.ts) use negative lookahead, which [Rust regex](https://docs.rs/regex/latest/regex/) excludes. The upstream [condition matcher](https://github.com/vercel/next.js/blob/v16.5.1/packages/next-routing/src/matchers.ts) attempts anchored then unanchored matches and supports named captures. Either use host JS matching, prove a supported subset at build time, or evaluate a bounded ECMAScript-compatible engine. Never interpret an unsupported rule as a miss.
- **Observable behavior.** Compare raw and decoded paths, case folding, repeated query values, redirects with fragments, header replacement, cookies, locale and data URLs. Preserve both the matched template and concrete invocation URL. Test against the upstream package and separately against [adapter adjustments](../src/routing-common.ts) such as routingPhases. Porting just the package does not reproduce our deployed behavior.
- **Host interface.** Build a versioned immutable graph once. Have a pure resolver return a final decision, a request to invoke middleware with continuation state, or an early decision to delegate. Keep HTTP, body streams, cancellation and cache operations in the host. Resume once with the proxy result. Establish eligibility before invoking middleware so unsupported cases never cause a replay.
- **Experiment.** Compare the upstream JS baseline, Rust native and Rust/Wasm using the same recorded inputs, with middleware both stubbed and real. Include graph initialization, memory, bridge copies, cold and warm latency, and decision mismatches. [Cloudflare](https://developers.cloudflare.com/workers/runtime-apis/webassembly/) and [Fastly](https://www.fastly.com/documentation/reference/compute/sdks/) offer Rust targets with different host bindings. Google's Proxy-Wasm limits still apply. A separate Linux Go proxy still needs an HTTP hop. A pure Rust resolver cannot remove it.

Prioritize a differential harness over a complete port. Start with exact paths and a proven subset of ordered rules, delegate unsupported graphs, and require identical middleware invocation, route, headers and query before enabling a case. Keep the upstream engine if the optional Rust path saves little end-to-end time.
