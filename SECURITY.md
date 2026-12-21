# Security

This document describes the security model of the infrastructure the adapter generates: what is hardened by default, what the trust boundaries actually are, and where the known limits sit. The short version lives in the README; this is the full reasoning.

## Reporting a vulnerability

Please report suspected vulnerabilities privately via GitHub's [private vulnerability reporting](https://github.com/nextjs/adapter-k8s/security/advisories/new) on this repository rather than opening a public issue. We'll acknowledge within a few days. The project is experimental and pre-1.0; there is no bug bounty.

## Threat model in one paragraph

The sensitive asset is the **internal dispatch secret**. The routing service resolves each request (runs middleware, classifies the route) and communicates its verdict to the pool servers via headers authenticated with a per-request HMAC **proof** derived from this secret. Anything that holds the secret can hand a pool a forged, pre-trusted verdict—including "middleware already ran"—and have middleware skipped for arbitrary requests. The secret is never on the wire, so a proof observed in transit authorizes only the request it was minted for—that one method, target, host, scheme, dispatch header set and matcher state, within a bounded freshness window, and on the cross-pool hop with that exact request body; but the routing service authenticates no callers, so anything that can reach it can have a request of its own choosing resolved and signed. The design therefore reduces to two questions: _who can reach the routing service_, and _who can obtain the secret at rest_. Everything below serves one of those two.

## Workload hardening

Pool and routing-service containers run as `USER node` with:

- `runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`
- all capabilities dropped, seccomp `RuntimeDefault`
- no service-account token mounted (the traffic-extension registration Job keeps its Workload Identity token—it needs it—but runs with the same hardening otherwise)
- writable scratch only via per-pod `emptyDir` mounts at `/tmp` and `/app/.next/cache`

## Network isolation

### Why reachability is the boundary

The ext_proc listener authenticates only the server (TLS with no client-certificate verification), and it answers an ordinary `request_headers` call from anyone who can open a stream. The reply carries a per-request dispatch **proof** rather than the secret itself, which bounds what an observer gets: a proof is bound to that request's method, target, authority, scheme witness, dispatch header set, middleware-matcher inputs and mint time, so it cannot be replayed against a different request, host, scheme or matcher state, nor re-sent after its freshness window closes. It does **not** bound who may ask. **Anything that can reach the routing service on `:8443` can submit a request it composed and receive a pool-trusted verdict for it**—on any path, including ones the CDN-side match condition normally excludes from the callout—and can spend the middleware compute behind the callout unmetered. Network policy is therefore not defense-in-depth here; it is the primary control until caller authentication lands (see [Known limits](#known-limits-and-planned-work)).

### GKE: strict ingress allowlist

The chart emits default-deny ingress NetworkPolicies with a positive allowlist:

| source                                                  | reaches                        | why                                                                                                                                                                                                          |
| ------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `35.191.0.0/16`, `130.211.0.0/22`, `2600:2d00:1:1::/64` | pools `:3000`, routing `:8443` | GFE proxy ranges for a global external Application Load Balancer with zonal `GCE_VM_IP_PORT` NEG backends—the topology this chart emits. The ext_proc callout arrives from the same ranges.                  |
| `35.191.0.0/16`, `2600:2d00:1:b029::/64`                | same                           | Health-check probers for GFE-based load balancers (the Gateway's pool checks and the routing tier's TCP check on `:8443`).                                                                                   |
| node CIDRs (auto-discovered)                            | pools `:3000`, routing `:8081` | kubelet liveness/readiness probes originate from the **node** IP, which no Google range covers. The template fails at render time if the range is unknown, rather than leaving every pod unready at rollout. |
| sibling pool pods (label selector)                      | pools `:3000`                  | cross-pool proxying. The routing service cannot originate pool traffic.                                                                                                                                      |

Both CIDR sets are discovered at deploy time (cluster subnetwork plus any node-pool subnets on Standard clusters); nothing needs setting by hand. To pin them, or to fall back to a pod-CIDR denylist:

```yaml
# .k8s-adapter/helm/values.override.yaml
global:
  networkPolicy:
    strict: true # default; false = 0.0.0.0/0-except-pod-CIDR denylist
    nodeCidrs: ["10.128.0.0/20"] # normally discovered
```

The denylist exists for compatibility but is **not** a boundary for the dispatch secret: its edge is the pod CIDR, and VMs on the VPC, `hostNetwork` pods using node IPs, and pods in peered clusters all sit outside it while still being routable to `:8443`. The allowlist is the default because it is what actually closes that.

What you accept in exchange:

1. Google publishes these ranges but guarantees nothing—new probers can appear without notification, and a future range addition would surface as unhealthy backends, not a warning.
2. IPv6 ranges are included unconditionally (inert on single-stack clusters).
3. The discovered node range is usually the whole cluster subnet, so any VM sharing that subnet keeps its reach—give the cluster its own subnet if that matters.
4. The allowlist trusts the Google LB ranges wholesale; a network-level control cannot distinguish _your_ load balancer's traffic from anything else sourced from those ranges.

Neither posture governs **egress** (`policyTypes: [Ingress]`), so pool → Valkey/GCS/Artifact Registry/DNS traffic is unaffected. Standard clusters are created with `--enable-network-policy`; Autopilot always enforces it. `deploy` discovers the pod and node ranges and **aborts** if it can't—`--allow-no-network-policy` deploys without isolation, which disables everything in this section.

### Generic clusters: Envoy Gateway

On GKE the ext_proc callout arrives over TLS from Google's frontend. In-cluster it is plain h2c, and what bounds it is the emitted NetworkPolicy: `:8443` admits only pods carrying **both** `gateway.envoyproxy.io/owning-gateway-name` (this release's Gateway) and `owning-gateway-namespace`, from the gateway's proxy namespace.

That is a tighter admission rule than IP ranges, but it rests on three preconditions:

- **Your CNI must enforce NetworkPolicy.** Some accept the objects and ignore them, which makes the policy decorative. Verified enforcing on Cilium; check yours.
- **`hostNetwork` pods bypass NetworkPolicy** in every implementation. A tenant permitted `hostNetwork` anywhere in the cluster can reach `:8443`.
- **The proxy namespace should be locked down**, since anything running there with matching labels is admitted.

If those do not hold for your cluster, treat the routing tier as callable by anything in the cluster — and therefore willing to issue a trusted routing verdict for any request that reaches it.

## The internal dispatch secret

**NetworkPolicy is a required part of this boundary, not a hardening extra.** The secret itself no longer travels on the wire: a trusted `ext_proc` reply (and each cross-pool hop) carries a per-request HMAC **proof** bound to the method, the request target, the authority, the forwarding witnesses that give the pool its scheme, the complete internal dispatch header set, and the request headers this build's middleware `matcher` conditions read. A proof observed in transit authenticates exactly the one request it was minted for, so reading one exchange no longer yields a credential that can be replayed against any pool.

Two limits on that sentence are worth stating precisely, because "the one request" is a property of the signed input tuple rather than of the transmission. Both are now bounded rather than open-ended:

- **Time.** The proof also binds its mint time, and a pool refuses one outside a freshness window — by default 120 s either side of its own clock (`2 x` the per-hop time-to-response-head budget, so it moves with `ADAPTER_K8S_HANDLER_TIMEOUT_MS`; `ADAPTER_K8S_DISPATCH_PROOF_MAX_AGE_MS` overrides it). Without that, a captured trusted exchange could be re-sent verbatim indefinitely — the tuple never changes. What has to fit in the window is the mint-to-verify delay, which is dominated by **ingress queueing**, not handler runtime: a burst pending in Envoy while a scale-up brings pods Ready is the realistic cause of `stale`, alongside clock skew. The future-dated half of the window is the same width on purpose — the mint time is inside the MAC, so only a legitimate signer with a fast clock can produce a future-dated proof, and a tight bound there would buy no integrity while turning a modest node clock offset into a cluster-wide loss of trusted dispatch. Rejection is the usual fail-safe: the dispatch headers are stripped and the pool re-resolves locally.
- **Body.** The cross-pool hop additionally binds a SHA-256 of the request body (it has the bytes buffered), and the receiving pool checks the body it received against that digest once it has read it — so an observed POST proof cannot be re-sent with different bytes. The `ext_proc` reply cannot do the same: the header-phase callout never sees a body, so it binds an explicit "no body" symbol. That residual is narrow by construction — a build **with** middleware never gets a proof for a body-capable request at all (the routing service clears the whole dispatch vocabulary for non-GET/HEAD and lets the pool resolve with the real body), and a build **without** middleware has no middleware verdict to steal.

A pool that refuses a presented proof — for any of these reasons — counts it on `adapter_k8s.pool.dispatch_proof.rejected{reason}` and logs it (throttled per reason). Trusted dispatch silently never engaging is a real failure mode, and it is meant to be visible. The `reason` is one of `malformed`, `mismatch`, `invalid-utf8`, `stale`, `premature`, `body-unexpected` or `body-mismatch`; `body-mismatch` is the one that means an active replay attempt rather than a configuration problem. The MAC is verified **before** UTF-8 decoding, freshness, and body-shape checks, so every reason other than `malformed` and `mismatch` is authenticated — an unauthenticated peer cannot manufacture an `invalid-utf8`/`stale`/`premature` incident or drown a real `mismatch` in noise.

What the proof does **not** do is authenticate callers to the routing service. `:8443` answers any peer that can open a stream to it, so anything that reaches the port can submit a request of its own composing and be handed a valid proof for it — including for paths the CDN-side match condition would normally keep away from the callout — and can spend the middleware compute behind it unmetered. Caller authentication (mTLS) remains an open item; until it lands, network admission is the caller check.

- Delivered to pods only via a Kubernetes Secret (`INTERNAL_HEADER_SECRET`), never on the wire; the proof derived from it is compared in constant time, and dispatch headers arriving without a valid proof are stripped.
- Derived deterministically per build—`HMAC-SHA256(key, "<release>\0<buildId>")`—where the key comes from `ADAPTER_K8S_INTERNAL_SECRET_KEY` or a 32-byte `.k8s-adapter/internal-secret.key` created on first build (mode `0600`). Re-emitting a build is byte-identical, and a deploy never rotates the secret out from under pods currently serving.
- Rotation (changing the key) is safe but not free: during the rollout window, old pods stop trusting dispatch headers and re-resolve locally, which runs middleware twice per request.

## Image provenance

`deploy` resolves every image to its immutable `@sha256:` digest **from the registry** and deploys that, with `imagePullPolicy: IfNotPresent`. A mutable tag would let a retag change what a pool runs on its next restart or scale-up—and these pods hold the dispatch secret and cache credentials. If a digest cannot be resolved, the deploy aborts unless `--allow-mutable-tags` is passed.

The **base** image is tracked by tag (`node:24-slim`) so upstream security patches keep flowing. For reproducible builds, pin it with `ADAPTER_K8S_NODE_BASE_DIGEST=sha256:…`—which you then own updating.

Rollback and cutover recovery take the literal image, dispatch Secret reference, and architecture
from the live routing Deployment or retained ReplicaSets owned by that Deployment’s controller UID.
ConfigMap registry, digest, and platform values cannot authorize an image. Missing or conflicting
workload history makes recovery fail closed. Keep the routing Deployment’s revision history.
A legacy workload revision may record a mutable tag; recovery preserves it with a warning. Treat
that like `--allow-mutable-tags`: verify the tag has not moved before using it.

## Cache security

Memorystore's own defaults are AUTH off and transit encryption off, and the chart's NetworkPolicies govern ingress to _pods_ only—so a plaintext instance is readable **and writable** by any workload with VPC reachability. Writable matters: overwriting cached HTML/RSC is content injection into the site.

The adapter therefore creates instances **with AUTH + TLS** (`SERVER_AUTHENTICATION`); pods connect over `rediss://` with the AUTH string and server CA injected from the connection Secret. Because AUTH is creation-only on Memorystore, there are three config states:

- `auth` unset (recommended): new instances get AUTH; a pre-existing plaintext instance is reused with a per-deploy warning rather than a forced cache wipe.
- `auth: true`: require it; refuse to reuse an instance that lacks it.
- `auth: false`: opt out; warns on every deploy. To secure an existing plaintext instance, destroy and recreate it.

Two rules regardless of provider:

- **Never commit a cache password.** `adapter.config.mjs` is typically in git; a literal `cache.password` leaks the AUTH string into repo history. Use the managed path or `password: process.env.VALKEY_PASSWORD`. Generated secrets under `.k8s-adapter/` are git-ignored and written `0600`; the config file itself is the exposure.
- **One instance, one tenant.** Rendered entries are scoped by build. Tag invalidations span builds of one release in a namespace. Neither prefix provides access control. Don't point two unrelated applications at the same instance.

## Cloud IAM: two identities, split by pod-assumability

- **`<release>-deploy`**—assumable by anyone who can create a Pod in the namespace, because the extension registration Job runs as it. It holds a custom IAM role named per release, limited to traffic-extension registration operations: no LB admin or `compute.viewer` role. Its IAM binding is project-wide, so the permitted operations are not isolated to that release’s resources.
- **`<release>-cli`**—bucket `objectAdmin` and repository-scoped Artifact Registry **writer**, with **no Workload Identity binding**, so no pod can assume it. Pushing images is a CLI operation; the in-cluster Job never pushes. It is deliberately not `repoAdmin`: retag rights on an already-deployed repository would turn pod-creation into dispatch-secret theft on the next restart.

`init` is idempotent and grants the CLI identity before revoking the deploy identity, so a failed run can never leave the release with neither identity holding a permission.

**If your CI impersonates a service account, point it at `<release>-cli`.** A pipeline authenticated as `<release>-deploy` loses push permissions the next time `init` runs.

**Residual risk:** the namespace is configurable and defaults to `default`. Without admission restrictions, an actor who can create Pods in the registration Job’s namespace can select its Kubernetes service account and mount that namespace’s Secrets. The deploy identity’s permitted traffic-extension operations apply project-wide, including other releases’ resources. Separate namespaces alone do not narrow that IAM binding.

## In-cluster lifecycle RBAC and admission reservation

Two optional features emit namespace-scoped ServiceAccounts with Kubernetes API access:

- **Previous-build retention cleanup (`<release>-retire-<hash>`)**: grants `deployments/scale` `patch` ONLY via `resourceNames` naming the already-parked standby build's Deployments (never populated during `helm upgrade` while the outgoing build is still live, armed only after cutover + state commit succeeds, and revoked immediately before `rollback` switches traffic back).
- **GitOps cutover Job (`<release>-cutover-sa`, `--cutover job`)**: scopes `secrets` `get`, `services` `patch`/`delete`, `deployments` `patch`/`delete`, `deployments/scale` `patch`/`update`, `horizontalpodautoscalers` `patch`/`delete`, `configmaps` `update`/`patch`/`delete`, and `batch/jobs` `delete` strictly via `resourceNames` to this release's emit-time object inventory, and omits `pods/exec` unless previous-build retention is enabled.

**Important residual limits of namespace-scoped RBAC:**

1. Setting `automountServiceAccountToken: false` on a ServiceAccount prevents accidental token mounting when a Pod omits the field, **not** intentional selection by a Pod creator (who can specify `automountServiceAccountToken: true`).
2. When `hasRoutingTier` is true, the in-cluster cutover Role must still hold `deployments` `patch` on `<release>-routing-service` (to revert the routing tier on gate failure), and Kubernetes RBAC does not apply `resourceNames` to `configmaps` `create`. Because a Deployment `patch` can alter that Deployment's pod template, treat `<release>-cutover-sa` as a sensitive release-lifecycle identity.

In shared namespaces where lower-trust principals can create Pods or Jobs, **either** run with `--cutover none` (using external/CLI cutover with no in-cluster cutover ServiceAccount) **or** apply the emitted Kubernetes 1.33+ `ValidatingAdmissionPolicy` (`templates/lifecycle-admission-policy.yaml`, opt-in via `--set admission.reserveLifecycleServiceAccounts=true` with `--set-json admission.allowedCutoverJobCreators='["<gitops-controller-sa>"]'`):

- Restricts `pods` selecting `<release>-retire-<hash>` or `<release>-cutover-sa` strictly to `request.userInfo.username == "system:serviceaccount:kube-system:job-controller"`.
- Denies all `pods/ephemeralcontainers` attachment on Pods using either lifecycle ServiceAccount.
- Restricts `batch/v1` `jobs` selecting `<release>-retire-<hash>` strictly to `system:serviceaccount:kube-system:cronjob-controller`, and enforces `allowedCutoverJobCreators` plus exact container image/command/args/env allowlists (blocking `NODE_OPTIONS` and command overrides) on `cutover-sa` Jobs.

## Other defaults

- **HTTPS redirect**: with TLS enabled, the chart emits an HTTP→HTTPS `RequestRedirect` route so plaintext is never served.
- **Input validation at every boundary**: release name, hostnames, registry, namespace, and build id are charset-validated before reaching Helm values, YAML, or the privileged registration Job. A custom `generateBuildId()` outside `[A-Za-z0-9._-]` fails the build.
- **Secrets never touch command lines, logs, or git** (`init` scaffolds `.k8s-adapter/` into `.gitignore`).
- **Reserved probe paths**: a route or static file at `/healthz` or `/readyz` fails the build, because those paths are read as the pod's own verdict—a static 200 at `/readyz` would promote a pod whose instrumentation failed.

## Known limits and planned work

- **No caller authentication on the ext_proc callout.** The per-request dispatch proof removed the replayable, wire-readable credential, but the routing service will still resolve and sign a request for any caller that reaches it. mTLS on the callout (via `BackendAuthenticationConfig` on GKE) would remove the dependency on network controls entirely and is the strongest planned fix. Until then, network reachability is the boundary.
- **Legacy workload history can be tag-pinned.** Recovery preserves the image recorded in an authorized workload revision. A retained legacy tag is used with a warning; verify it before rollback because the routing tier holds the dispatch secret. Missing workload history cannot be replaced with ConfigMap image metadata.
- **`hostNetwork` pods bypass NetworkPolicy** in both postures and on every CNI.
- **Escape hatches disable guarantees.** `--allow-no-network-policy` and `--allow-mutable-tags` exist for constrained environments and turn off the controls described above; they are opt-in and loud.
- **Namespace isolation.** Moving the registration Job's work into the CLI—removing the in-cluster identity altogether—is the preferred fix for the shared-namespace residual, ahead of per-release namespaces plus an admission policy.
