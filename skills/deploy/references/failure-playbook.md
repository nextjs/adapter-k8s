# Failure Playbook

Every deploy readiness gate aborts before pool traffic switches and attempts to restore the routing tier (manifest + image) to the previous build. Check the printed edge-revert lines to verify restoration succeeded. Because the previous build's pools keep serving, the normal recovery is to fix the root cause and re-run `npx adapter-k8s deploy`, not `rollback`.

## Gate-by-gate diagnosis

| Failure message                                                    | Cause                                                                                                                                                | Remediation                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Deployment <name> did not finish rolling out within <n>s`         | New pool pods did not become Ready within the 600s rollout window (crash loop, image pull error, or scheduling failure).                             | Inspect `kubectl logs deployment/<name> -n <ns> --tail=40` and `kubectl describe pod`. Pods `Pending` with `node(s) didn't match Pod's node affinity/selector` indicate a platform mismatch (rebuild with `ADAPTER_K8S_TARGET_PLATFORM=linux/arm64` on ARM nodes). |
| `Routing service (...) did not become healthy within <n>s`         | The in-place routing Deployment rollout failed or timed out (budget is derived from live replica count x 285s, floored at 600s and capped at 1800s). | Inspect `kubectl logs -l app.kubernetes.io/component=routing-service -n <ns> --tail=40`.                                                                                                                                                                           |
| `ext_proc registration job (...) did not complete` (GKE)           | The GKE traffic-extension registration Job failed.                                                                                                   | Inspect `kubectl logs job/<release>-route-ext-<digest> -n <ns>` (exact job name printed in error).                                                                                                                                                                 |
| `EnvoyExtensionPolicy (...) is not Accepted` (Envoy Gateway)       | Envoy Gateway rejected or did not reconcile the policy.                                                                                              | Run `kubectl describe envoyextensionpolicy <release>-routing-extproc -n <ns>`. Check that the GatewayClass is Envoy-managed and the target Gateway/HTTPRoute exists.                                                                                               |
| `Composition-plan readiness failed`                                | A target-contributed resource did not reach its declared readiness condition.                                                                        | Run `npx adapter-k8s doctor` to see per-resource readiness details.                                                                                                                                                                                                |
| `DEPLOY FAILED: New build did not become healthy within 2 minutes` | Pods exist, but `/readyz` did not return 200 or ready count stayed below the outgoing build's live replica count.                                    | See the 2-minute health gate section below.                                                                                                                                                                                                                        |

## The 2-minute health gate

Each pool must reach at least as many Ready pods (answering `200` on `/readyz`) as the outgoing build was serving (minimum 1 for new pools). Failure output includes:

- Per-pod phase and `/readyz` response body (`reason` explains startup failures such as `instrumentation register() failed` or `route module /x failed to load`).
- `Capacity gate: ... <pool>: 2/6 ready`: pods are healthy, but too few have scheduled or finished pulling images. Check `kubectl get events -n <ns>` for scheduling pressure.
- Error lines extracted from pod logs.

Follow up with `npx adapter-k8s doctor` and `npx adapter-k8s tail` (verify `kubectl config current-context` and add `--yes` for unpinned portable targets).

**Autoscaled cluster caveat:** If pods fail readiness only on newly added nodes, the strict NetworkPolicy's kubelet allowlist snapshot is stale. Pin the node subnet CIDR in cluster network config (or `provider.generic.nodeCidrs`) and redeploy.

## When to roll back

Use `rollback` only after a build passed every gate, switched traffic, and misbehaved under live traffic:

```bash
npx adapter-k8s rollback
```

- Scales the previous build back up, reverts the routing image and manifest snapshot together, and switches Service selectors back.
- Symmetric: running `rollback` again rolls forward.
- Do not run `rollback` after a failed `deploy`—traffic never moved.
- Routing image recovery reads from the live routing Deployment or its retained ReplicaSets (ConfigMap state cannot authorize an image). Missing or conflicting history aborts recovery; legacy tags in workload history are preserved with a warning.
- If the previous deploy used `--allow-unretained-manifest`, rollback to that build is image-only.

## Why not `helm rollback`

Helm revisions capture pre-cutover state before verified Service selector switches and state commits. A raw `helm rollback`:

- Leaves adapter deploy state, routing manifests, pool capacity, and CDN invalidation out of sync.
- Can restore pre-cutover Service selectors pointing at scaled-to-zero pods.
- Can conflict with HPA-owned `replicas` on Helm 4.
- Can mismatch the routing image and mounted manifest, causing the routing pod to crashloop by design.

Always use `npx adapter-k8s rollback`.

## Escape-hatch flags

Use only deliberately, never as defaults:

| Flag                          | Bypasses                                                            | Trade-off                                                                          |
| ----------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `--allow-no-network-policy`   | Abort when pod/node CIDRs cannot be discovered                      | Deploys without strict ingress NetworkPolicy isolation.                            |
| `--allow-mutable-tags`        | Abort when a registry digest cannot be resolved                     | Deploys unresolved images by mutable tag (retags change code on restart/scale-up). |
| `--allow-unretained-manifest` | Abort when the outgoing build's routing manifest cannot be retained | Rollback to that outgoing build becomes image-only (`doctor` warns).               |
| `--yes` / `-y`                | Unpinned kubectl context confirmation prompt                        | You are responsible for verifying the active context (intended for CI).            |

## Local reproduction

Run `npx adapter-k8s emulate` to test the full Envoy -> routing service -> pool path on one machine (`--skip-build` reuses the last adapter-wired build; `--port` changes the Envoy port from default `8080`).
