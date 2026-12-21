# Symptom Branches

Each branch assumes `npx adapter-k8s doctor` has already been run. Substitute `<release>` and `<ns>` from `.k8s-adapter/infrastructure.json`.

## CrashLoopBackOff

Doctor reports `Pod logs: FAIL — Fatal error in <pod>: ...` for fatal errors such as `FATAL` or `Cannot find module` (ordinary app error logs produce a `WARN` only).

**Missing adapter runtime bundle:** The container fails with `Cannot find module` if an older image was built without staging the adapter runtime bundles (current versions fail at build time instead).

```bash
kubectl logs <pod> -n <ns> --tail=50
# Fix: reinstall/rebuild @next-community/adapter-k8s, then run `npx adapter-k8s deploy` without --skip-build
```

If a **routing pod** exits intentionally on startup, see [Routing manifest vs build](#routing-manifest-vs-build).

## Image pull and platform

- **`ImagePullBackOff` (digest not found in registry):** Digest lookup is registry-first because Podman converts manifests on push, causing local digests to differ from registry digests. Use `deploy`'s registry resolution rather than `--allow-mutable-tags`.
- **`ImagePullBackOff` (403 against Artifact Registry):**
  1. Missing Artifact Registry Reader grant on the node service account: re-run `npx adapter-k8s init` or grant Artifact Registry Reader.
  2. Chart built for another target/registry: re-run `npx adapter-k8s deploy` without `--skip-build`.
- **Wrong platform (`Pending` / `FailedScheduling`, or `exec format error`):** Builds default to `linux/amd64` on all hosts (including Apple Silicon) and stamp a `kubernetes.io/arch` node selector. Deploying an amd64 build onto arm64 nodes leaves pods `Pending` with `node(s) didn't match Pod's node affinity/selector` (`exec format error` occurs only if the selector was removed). Check node architecture (`kubectl get nodes -o jsonpath='{.items[*].status.nodeInfo.architecture}'`) and rebuild with `ADAPTER_K8S_TARGET_PLATFORM=linux/arm64` (no `--skip-build`).

## Routing manifest vs build

Signature: routing pods crash with `Routing manifest mismatch: ... does not match the manifest this image was built with`, or `doctor` warns `Rollback ready ... routing manifest was NOT retained`.

Each routing image bakes its manifest into `BAKED_CONFIG_DIR` and refuses to serve any mounted manifest whose SHA-256 differs. Common causes:

- **Partial manual rollback** that reverted the ConfigMap without the image (or vice versa). Use `npx adapter-k8s rollback` or redeploy.
- **Out-of-band ConfigMap edit.** Redeploy to restore the build's manifest.
- **Previous deploy used `--allow-unretained-manifest`.** Rollback to that build is image-only; deploy twice to restore a full rollback target.

Unexpected 404s on valid routes usually mean the routing tier and pools are on different builds. Compare `Current build` in `doctor` with the routing Deployment image (`kubectl get deploy <release>-routing-service -n <ns> -o jsonpath='{.spec.template.spec.containers[0].image}'`).

## Middleware and ext_proc

First verify whether an effect your middleware produces (a header, rewrite, or redirect) is present:

```bash
curl -sI https://<host>/ | grep -i <your-middleware-header>
```

**GKE (traffic extension):**

- `ext_proc traffic extension: FAIL — not registered` or `covers N/M forwarding rules`: run `npx adapter-k8s deploy` to re-run the registration Job and cover all rules (including `http://`).
- `routing backend scheme: FAIL — <scheme>`: must be `EXTERNAL_MANAGED`. Delete the `<release>-routing-service` backend service and re-run `init` + `deploy`.
- `routing backend NEG: FAIL — no NEG attached`: redeploy.
- `routing health check: WARN — <type>`: `<release>-routing-ready-hc` must use HTTP port `8081` at `/readyz`. Re-run `npx adapter-k8s init` with your original options to grant `compute.healthChecks` permissions, then rebuild and deploy. Do not delete the legacy `<release>-routing-hc` manually before `destroy`.

**Envoy Gateway (`EnvoyExtensionPolicy`):**

If `deploy` reports the policy is not `Accepted`, inspect it:

```bash
kubectl describe envoyextensionpolicy <release>-routing-extproc -n <ns>
```

Verify that the GatewayClass controller is Envoy Gateway and that the referenced Gateway or HTTPRoute exists.

- **Fail-closed 500s are expected when the routing service is down:** With `routingService.failureMode: "auto"`, apps with middleware fail closed (500) rather than bypassing middleware.
- **All requests return 500 (`ext_proc_error_gRPC_error_14`) due to `ingressSources`:** Standard Envoy proxy pods carry `gateway.envoyproxy.io/owning-gateway-name` and `gateway.envoyproxy.io/owning-gateway-namespace` (not `owning-gatewayclass`, which applies only under `mergeGateways: true`). Under strict NetworkPolicy, selecting only the class label blocks Envoy -> `ext_proc`. Use `envoyGatewayIngressSources` with the matching mode:

  ```bash
  kubectl get pods -n envoy-gateway-system --show-labels | grep owning-gateway
  kubectl get networkpolicy -n <ns> -o yaml | grep -A6 podSelector
  ```

- **Envoy Gateway controller `CrashLoopBackOff` after upgrading 1.5.x -> 1.8.x:** Logs show `no matches for kind "ListenerSet" in version "gateway.networking.k8s.io/v1"` because `helm upgrade` skips CRDs. Server-side apply the chart CRDs and restart the controller:

  ```bash
  helm pull oci://docker.io/envoyproxy/gateway-helm --version v1.8.3 --untar
  kubectl apply --server-side --force-conflicts -f gateway-helm/charts/crds/crds/gatewayapi-crds.yaml
  kubectl apply --server-side --force-conflicts -f gateway-helm/charts/crds/crds/generated/
  kubectl delete pod -n envoy-gateway-system -l control-plane=envoy-gateway
  ```

## Service selector drain (503 while everything looks green)

Doctor signature: `Active Service endpoints: <svc>: FAIL — 0 ready endpoints — selector matches no ready pods (origin will 503)`.

If an active Service's `app.kubernetes.io/version` selector does not match running pods' labels, Deployments look healthy while origin requests return 503 (`failed_to_connect_to_backend`):

```bash
kubectl get svc <svc> -n <ns> -o jsonpath='{.spec.selector}'
kubectl get pods -n <ns> -l app.kubernetes.io/name=<release> --show-labels
# Fix: run `npx adapter-k8s deploy` or `npx adapter-k8s rollback`; do not hand-edit selectors.
```

## Shared cache

Symptom: `revalidateTag` / `revalidatePath` only invalidates one replica, PPR/ISR stays stale on other pods, or Valkey sees no writes. Check in order:

1. **Cache enabled?** Confirm `cache: { enabled: true, provider: 'valkey' }` in `adapter.config.mjs`.
2. **Custom `cacheHandler` collision:** If build logs show `cache.enabled but next.config already sets cacheHandler — keeping yours`, remove your custom `cacheHandler` to use the adapter's shared store.
3. **`VALKEY_URL` present in pods?** Check `kubectl exec ... -- env | grep VALKEY`. Without `VALKEY_URL`, the handler falls back to local disk. Managed Memorystore needs `projectId` in `infrastructure.json`; BYO needs `cache.url`.
4. **Outdated adapter build:** Rebuild with a current adapter version (older builds could silently skip handler registration).

AUTH warnings (`accepts UNAUTHENTICATED connections`) are a security posture warning, not a sharing failure; see `cache.memorystore.auth` in `dist/types.d.ts`.

## NetworkPolicy

Some CNIs accept NetworkPolicy resources without enforcing them. Test enforcement directly from a pool pod:

```bash
# The routing tier's ext_proc port (:8443) must be unreachable from pool pods
# (it authenticates no callers and issues signed dispatch proofs to any reachable peer):
kubectl exec -n <ns> deploy/<pool-deployment> -- node -e \
  'require("net").connect(8443,"<release>-routing-service").on("error",e=>{console.log(e.code);process.exit(0)}).on("connect",()=>{console.log("REACHABLE — policy NOT enforced");process.exit(1)})'
# Expected: ECONNREFUSED (k3s) or timeout (Cilium). "REACHABLE" means your CNI is not enforcing NetworkPolicy.
```

If reachable, enable a policy-enforcing CNI (such as Cilium or Calico; GKE Standard requires `--enable-network-policy`) and ensure `--allow-no-network-policy` was not used. On autoscaling non-GKE clusters, pin the node subnet CIDR (`network.nodeCidrs` or legacy `provider.generic.nodeCidrs`) so newly joined nodes' kubelets can probe pods.
