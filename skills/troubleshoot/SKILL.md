---
name: troubleshoot
description: adapter-k8s deployment diagnosis expert guidance. Use when debugging a deployed release — pods CrashLoopBackOff, 404s or wrong routing, middleware not running at the edge, cache not shared across replicas, NetworkPolicy not enforced, ImagePullBackOff, 503 from the load balancer, or failing doctor checks. Triggers on "why isn't my deploy working" and any adapter-k8s doctor FAIL output.
---

# Deployed Release Troubleshooting

Diagnose `@next-community/adapter-k8s` releases by running `npx adapter-k8s doctor` first, reading its `PASS` / `WARN` / `FAIL` lines, and starting with any printed `Fix:` line. Base every diagnosis on command output.

## Rules

- **Run `doctor` first.** It checks prerequisites, `infrastructure.json`, `adapter.config.*`, deploy state, Gateway/HTTPRoute acceptance, pool Deployments, active Service endpoints, pod logs, LB backend health, `ext_proc` wiring, and per-host DNS/TLS in one pass (exits 1 on any `FAIL`).
- **Verify release name resolution.** Order is `--release-name` -> digest-verified local composition plan -> `releaseName` in `.k8s-adapter/infrastructure.json` -> sanitized directory name. Running from the wrong directory without those files targets the wrong release.
- **A `Deploy state` FAIL blocks deploys.** `deploy` refuses to run when cluster state is unreadable so it cannot misread a live release as a first install.
- **Never hand-edit `<release>-routing-manifest` or active Service selectors.** The routing pod rejects manifests that do not match its baked digest, and Helm overwrites the `managed-by` label on Services.
- **Interrupted GKE backend warm-up:** Confirm the prior CLI exited and pause release automation. Only for an interrupted single-pool GKE rollback with one unchanged active Service, inspect `adapter-k8s.io/backend-warmup`, verify it matches the committed build pair, and run `npx adapter-k8s rollback --resume-warmup <label>` with the exact `label` from that annotation. For interrupted deploys or failed validation, keep both builds running and escalate.
- **Rebuild when redeploying fixes:** Omit `--skip-build` so chart values, registry, namespace, platform, and manifests stay consistent.

## Quick start

```bash
# 1. Full health check
npx adapter-k8s doctor

# 2. Live logs across routing and pool pods
npx adapter-k8s tail          # confirm kubectl current-context and add --yes if unpinned

# 3. Deployment overview and pod counts
npx adapter-k8s describe
```

## Decision tree

Match the dominant symptom from `doctor` output:

- **Pods `CrashLoopBackOff`** (`Pod logs: Fatal error ... Cannot find module`) -> [references/symptoms.md](references/symptoms.md#crashloopbackoff)
- **`ImagePullBackOff` / `FailedScheduling` / `exec format error`** -> [references/symptoms.md](references/symptoms.md#image-pull-and-platform)
- **404s / wrong routing / `Routing manifest mismatch`** -> [references/symptoms.md](references/symptoms.md#routing-manifest-vs-build)
- **Middleware not running / `ext_proc` or `EnvoyExtensionPolicy` failures** -> [references/symptoms.md](references/symptoms.md#middleware-and-ext_proc)
- **503 from LB while pods are Ready (`0 ready endpoints`)** -> [references/symptoms.md](references/symptoms.md#service-selector-drain-503-while-everything-looks-green)
- **Cache not shared across replicas** -> [references/symptoms.md](references/symptoms.md#shared-cache)
- **NetworkPolicy not enforced (pool can reach `routing-service:8443`)** -> [references/symptoms.md](references/symptoms.md#networkpolicy)
- **DNS / TLS / certificate stuck** -> follow the per-host `Fix:` lines printed by `doctor` (A record to Gateway IP, CNAME for certificate authorization; managed certs can take up to 60 minutes to provision).

## Reading `doctor` output

| Doctor check                | `FAIL` / `WARN` meaning                      | First move                                                   |
| --------------------------- | -------------------------------------------- | ------------------------------------------------------------ |
| Composition target          | `kubectl` targets the wrong cluster          | Switch context or rebuild for the intended cluster           |
| Deploy state                | Cluster state ConfigMap unreadable           | Restore cluster access; `deploy` is blocked until resolved   |
| Gateway / HTTPRoute         | Gateway API resource not `Accepted`          | `kubectl describe gateway <release>-gateway -n <ns>`         |
| Pool: `<name>`              | `0/N` ready replicas                         | `kubectl describe deployment/<name> -n <ns>`, then pod logs  |
| Active Service endpoints    | Selector matches no ready pods (origin 503s) | Compare Service `app.kubernetes.io/version` vs. pod labels   |
| ext_proc traffic extension  | Edge middleware not wired (GKE)              | `npx adapter-k8s deploy` to re-run the registration Job      |
| routing backend scheme      | Backend scheme is not `EXTERNAL_MANAGED`     | Delete backend service and re-run `init` + `deploy`          |
| routing health check (WARN) | HTTP readiness check missing                 | Re-run `init` with original options, rebuild, and deploy     |
| Rollback ready (WARN)       | Previous build's manifest not retained       | Rollback is image-only; see § Routing manifest vs build      |
| LB health                   | Current-build backends unhealthy             | Run the printed `gcloud compute backend-services get-health` |

Deployment tags in `describe`/`doctor`: no tag = current build, `[previous]` at `0/0` = healthy rollback target, `[old]` at `0/0` = pending cleanup, `[unknown]` = missing version label.

## Verifying the fix

```bash
npx adapter-k8s doctor          # must exit 0
# Confirm middleware executed by checking a response header your middleware sets:
curl -sI https://<host>/ | grep -i <your-middleware-header>
```

Use `npx adapter-k8s emulate` to reproduce the Envoy -> routing -> pool request path locally when separating application issues from cluster issues.
