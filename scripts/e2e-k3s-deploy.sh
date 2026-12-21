#!/usr/bin/env bash
set -euo pipefail
: "${K3S_TEST_CONTEXT:?run e2e-k3s.sh}" "${K3S_TEST_NAMESPACE:?run e2e-k3s.sh}"
function in_pod_namespace() {
  "${KUBECTL:-kubectl}" --context="$K3S_TEST_CONTEXT" --namespace="$K3S_TEST_NAMESPACE" "$@"
}
SUITE_ENV_JSON='{}'
if [ -n "${ADAPTER_K8S_E2E_ENV_SNAPSHOT:-}" ] && [ -f "${ADAPTER_K8S_E2E_ENV_SNAPSHOT}" ]; then
  SUITE_ENV_JSON="$(node "$ADAPTER_DIR/scripts/e2e-cluster-env.mjs" "${ADAPTER_K8S_E2E_ENV_SNAPSHOT}")"
fi
cat > adapter.config.mjs <<CONFIG
import {createK8sAdapter, defineTarget, kubernetesCluster, gatewayApiExposure, envoyNativeRouting} from "@next-community/adapter-k8s";
export default createK8sAdapter({
  pools: {default: {
    routes: ["appPages", "appRoutes", "pages", "pagesApi"],
    scaling: {min: 1, max: 1, targetCPU: 70},
  }},
  cache: {enabled: true, url: process.env.K3S_TEST_FIXTURE === "helm" ? "redis://fixture-cache:6379" : "redis://127.0.0.1:6379"},
  env: ${SUITE_ENV_JSON},
  // The suite gateway deliberately requires closed ext_proc even for fixtures
  // without middleware. Their production "auto" policy would otherwise be open.
  ...(process.env.K3S_SUITE_RUN ? { routingService: { failureMode: "closed" } } : {}),
  containerStrategy: "traced-assets",
  // Compile the portable Envoy target. The test stages the contexts only,
  // without installing Gateway API resources on the shared cluster.
  target: defineTarget({
    cluster: kubernetesCluster(),
    exposure: gatewayApiExposure({
      className: "eg",
      hosts: [{hostname: "e2e.localhost", tls: {enabled: false}}],
      ingressSources: {cidrs: ["127.0.0.1/32"], podSelectors: []},
    }),
    routing: envoyNativeRouting({gatewayClassName: "eg", escapedSlashes: "external"}),
  }),
});
CONFIG
# Monorepo fixtures build Next.js inside a workspace subproject (e.g. apps/web,
# project-a) identified by vercel.json's outputDirectory. Copy adapter.config.mjs
# there so config-loader.ts finds it when next build runs inside the subproject.
if [ -f vercel.json ]; then
  SUBPROJECT_DIR="$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const cfg = JSON.parse(fs.readFileSync("vercel.json", "utf8"));
    if (typeof cfg?.outputDirectory !== "string" || !cfg.outputDirectory) process.exit(0);
    const dir = path.dirname(cfg.outputDirectory);
    if (!dir || dir === ".") process.exit(0);
    const root = fs.realpathSync(process.cwd());
    const resolved = path.resolve(root, dir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) process.exit(0);
    const rel = path.relative(root, fs.realpathSync(resolved));
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) process.exit(0);
    process.stdout.write(rel);
  ' 2>/dev/null || true)"
  if [ -n "$SUBPROJECT_DIR" ]; then
    cp adapter.config.mjs "${SUBPROJECT_DIR}/adapter.config.mjs"
  fi
fi
export ADAPTER_K8S_SKIP_STAGING=0
source "$ADAPTER_DIR/scripts/e2e-setup-common.sh"

assets="$ADAPTER_DIR/scripts/k3s"
stage="${APP_PROJECT_DIR:-.}/.k8s-adapter/output"
[[ -f "$stage/pools/default/context/pool-server.cjs" && -f "$stage/routing-service/context/routing-service.cjs" ]]
if [[ "${K3S_TEST_FIXTURE:-}" == helm ]]; then
  source "$assets/deploy-helm.sh"
else
  # The admin listener stays inside the pod. Only forward Envoy's application listener.
  cat "$ADAPTER_DIR/integration/envoy.yaml" > .adapter-envoy.yaml
  printf '\nadmin:\n  address: {socket_address: {address: 127.0.0.1, port_value: 9901}}\n' >> .adapter-envoy.yaml
  in_pod_namespace create configmap runtime --from-file=envoy.yaml=.adapter-envoy.yaml \
    --from-file="$assets/start.cjs" --from-file="$assets/stats.cjs" >&2
  in_pod_namespace create -f "$assets/pod.yaml" >&2
  in_pod_namespace wait pod/pool --for=condition=Ready --timeout=90s >&2
  tar -C "$stage" -czf - pools/default/context routing-service/context |
    in_pod_namespace exec -i pool -c runtime -- tar -C /tmp -xzf -
  printf '%s\n%s\n' "$BUILD_ID" "$DEPLOYMENT_ID" |
    in_pod_namespace exec -i pool -c runtime -- sh -c 'cat > /tmp/ids && mv /tmp/ids /tmp/ready'

fi
if [[ -n "${K3S_SUITE_RUN:-}" ]]; then
  # The supervisor owns kubectl even if the upstream cleanup hook never runs.
  bash "$assets/suite-fixture.sh" forward > .adapter-forward.log 2>&1 </dev/null &
  forward=$!
else
  # Save the actual kubectl PID for the standard harness cleanup hook.
  "${KUBECTL:-kubectl}" --context="$K3S_TEST_CONTEXT" --namespace="$K3S_TEST_NAMESPACE" \
    port-forward --address 127.0.0.1 pod/pool :8080 > .adapter-forward.log 2>&1 </dev/null &
  forward=$!
  echo "$forward" > .adapter-server.pid
fi
reason="port-forward did not bind a local port"
for _ in {1..90}; do
  kill -0 "$forward" 2>/dev/null || { reason="port-forward exited before readiness"; break; }
  port="$(sed -n 's/^Forwarding from 127.0.0.1:\([0-9]*\) .*/\1/p' .adapter-forward.log | head -1)"
  if [[ -n "$port" ]]; then
    if status=$(curl --noproxy '*' --max-time 2 -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/healthz"); then
      if [[ $status == 200 ]]; then
        reason="Envoy stats snapshot failed after healthy /healthz"
        in_pod_namespace exec pool -c runtime -- node /config/stats.cjs snapshot || break
        echo "http://localhost:$port"
        exit 0
      fi
      reason="/healthz returned HTTP $status"
    else
      reason="/healthz transport failed (curl $?)"
    fi
  fi
  sleep .5
done
kill "$forward" 2>/dev/null || true
echo "K3s gateway readiness failed: $reason" | tee -a "$DEPLOY_LOG"
exit 1
