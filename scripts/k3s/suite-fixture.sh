#!/usr/bin/env bash
# Per-deployment hooks for e2e-k3s-suite.sh. A generated name is never enough
# to authorize cleanup. The API must also match this invocation's random label.
set -euo pipefail
umask 077
[[ ${K3S_TEST_CONTEXT:-} == k3s-lab && ${K3S_TEST_FIXTURE:-} == helm &&
   ${K3S_SUITE_RUN:-} =~ ^[a-f0-9]{32}$ && -d ${K3S_SUITE_DIR:?}/live ]] || exit 2
dir="$K3S_SUITE_DIR"
label=adapter-k8s.dev/suite
marker=".adapter-k3s-$K3S_SUITE_RUN"
cluster(){ "${KUBECTL:-kubectl}" --context=k3s-lab --request-timeout=60s "$@"; }
owned(){ [[ $ns =~ ^adapter-e2e-$K3S_SUITE_RUN-[a-z0-9]{5}$ && -f "$dir/live/$ns" ]]; }
record_failure(){
  # The upstream harness can swallow hook errors. Keep a reason per namespace
  # so a failed wrapper can be diagnosed even when Jest itself passed.
  printf '%s failed for %s\n' "$1" "$ns" >> "$dir/failed"
}
release(){
  owned || return 1
  rm -f "$dir/live/$ns"
  cluster delete namespace --selector="$label=$K3S_SUITE_RUN" --field-selector="metadata.name=$ns" \
    --ignore-not-found --wait=false >&2 || { record_failure "namespace cleanup"; return 1; }
}
case "${1:-}" in
deploy)
  [[ ! -e "$dir/stop" && ! -e "$marker" && -s "${ADAPTER_K8S_PREBUILT_TARBALL:?}" ]]
  ns=$(printf '{"apiVersion":"v1","kind":"Namespace","metadata":{"generateName":"adapter-e2e-%s-","labels":{"%s":"%s"}}}' \
    "$K3S_SUITE_RUN" "$label" "$K3S_SUITE_RUN" | cluster create -f - -o 'jsonpath={.metadata.name}')
  [[ $ns =~ ^adapter-e2e-$K3S_SUITE_RUN-[a-z0-9]{5}$ ]] || exit 1
  touch "$dir/live/$ns"
  trap 'release' EXIT
  trap 'exit 143' TERM HUP INT
  echo "$ns" > "$marker"
  export K3S_TEST_NAMESPACE="$ns"
  timeout --kill-after=10s 510s bash "$ADAPTER_DIR/scripts/e2e-k3s-deploy.sh"
  trap - EXIT
  ;;
cleanup)
  # Next invokes cleanup even when the deployment failed before creating a pod.
  [[ -f "$marker" ]] || exit 0
  ns=$(cat "$marker")
  owned || exit 0
  trap 'release' EXIT
  # A setup-only test may issue no requests. Probe the routed listener once
  # after its readiness snapshot and check both native processing and TLS.
  if [[ ${NEXT_TEST_DEPLOY_URL:-} =~ ^http://localhost:([0-9]{1,5})/?$ ]] &&
     curl -fsS --noproxy '*' --max-time 5 "http://127.0.0.1:${BASH_REMATCH[1]}/healthz" >/dev/null &&
     cluster -n "$ns" exec pool -c runtime -- node /config/stats.cjs helm; then
    echo "$ns" >> "$dir/verified"
  else
    # Upstream logs and ignores cleanup hook failures. Propagate independently.
    record_failure "traffic verification"
    exit 1
  fi
  ;;
forward)
  ns=${K3S_TEST_NAMESPACE:?}
  owned || exit 1
  "${KUBECTL:-kubectl}" --context=k3s-lab --namespace="$ns" port-forward --address 127.0.0.1 pod/pool :8080 &
  pid=$!
  stop(){
    trap - TERM HUP INT EXIT
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
    if [[ ! -e "$dir/stop" ]] && owned; then
      record_failure "port-forward"
      release
    fi
  }
  trap stop TERM HUP INT EXIT
  # Never signal a PID from a file. This process owns the port-forward and
  # cleans up if a test worker disappears, even while other suites continue.
  while [[ ! -e "$dir/stop" && $SECONDS -lt 620 ]] && owned && kill -0 "$pid" 2>/dev/null; do sleep 1; done
  ;;
*) exit 2 ;;
esac
