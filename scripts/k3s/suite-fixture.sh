#!/usr/bin/env bash
# Per-deployment hooks for e2e-k3s-suite.sh. A generated name is never enough
# to authorize cleanup. The API must also match this invocation's random label.
set -euo pipefail
umask 077
GKE_CONTEXT_RE='^gke_[a-z][a-z0-9-]{4,28}[a-z0-9]_[a-z]+-[a-z]+[0-9](-[a-z])?_[a-z][a-z0-9-]{0,39}$'
allowed_context(){
  if [[ ${K3S_TEST_CONTEXT:-} == k3s-lab ]]; then
    return 0
  fi
  [[ ${K3S_TEST_CONTEXT:-} =~ $GKE_CONTEXT_RE &&
     -n ${K3S_SUITE_DIR:-} &&
     ${KUBECONFIG:-} == "$K3S_SUITE_DIR/kubeconfig" &&
     -f "$K3S_SUITE_DIR/kubeconfig" ]]
}
allowed_context && [[ ${K3S_TEST_FIXTURE:-} == helm &&
   ${K3S_SUITE_RUN:-} =~ ^[a-f0-9]{32}$ && -d ${K3S_SUITE_DIR:?}/live ]] || exit 2
dir="$K3S_SUITE_DIR"
label=adapter-k8s.dev/suite
marker=".adapter-k3s-$K3S_SUITE_RUN"
cluster(){ "${KUBECTL:-kubectl}" --context="$K3S_TEST_CONTEXT" --request-timeout=60s "$@"; }
owned(){ [[ $ns =~ ^adapter-e2e-$K3S_SUITE_RUN-[a-z0-9]{5}$ && -f "$dir/live/$ns" ]]; }
record_failure(){
  # The upstream harness can swallow hook errors. Keep a reason per namespace
  # so a failed wrapper can be diagnosed even when Jest itself passed.
  printf '%s failed for %s\n' "$1" "$ns" >> "$dir/failed"
}
# A file may contain many sequential tests, each with its own timeout. The
# deploy hook is exec'd directly by Next's worker. Track that worker across
# the short-lived timeout/deploy processes, including PID reuse on Linux.
worker_identity(){
  local pid=$1 stat
  [[ $pid =~ ^[1-9][0-9]*$ && $pid != 1 ]] && kill -0 "$pid" 2>/dev/null || return 1
  if [[ -d /proc/self ]]; then
    read -r stat < "/proc/$pid/stat" || return 1
    # Skip pid and the parenthesized comm, which may itself contain spaces.
    set -- ${stat##*) }
    [[ $1 != Z && ${20} =~ ^[0-9]+$ ]] || return 1
    printf '%s:%s' "$pid" "${20}"
  else
    printf '%s' "$pid"
  fi
}
diagnose(){
  # Pod messages, container logs and raw forwarding stderr can contain app
  # data. Keep only status fields and known transport signals for this fixture.
  {
    printf 'phase=%s\n' "$1"
    if [[ -f .adapter-forward.log ]]; then
      tail -c 4096 .adapter-forward.log |
        grep -Eio 'forwarding from|handling connection|connection refused|lost connection|error forwarding port|unexpected EOF|i/o timeout' |
        tail -n 8 || true
    fi
    local get=("${KUBECTL:-kubectl}" --context="$K3S_TEST_CONTEXT" --namespace="$ns" --request-timeout=5s get)
    "${get[@]}" pods -o 'custom-columns=NAME:.metadata.name,PHASE:.status.phase,READY:.status.containerStatuses[*].ready,RESTARTS:.status.containerStatuses[*].restartCount,WAITING:.status.containerStatuses[*].state.waiting.reason,EXIT:.status.containerStatuses[*].lastState.terminated.exitCode' ||
      echo "pod status unavailable"
    "${get[@]}" events --field-selector=type=Warning -o 'custom-columns=KIND:.involvedObject.kind,NAME:.involvedObject.name,REASON:.reason,COUNT:.count' |
      tail -n 12 || echo "events unavailable"
  } > "$dir/$ns.diagnostics" 2>/dev/null || true
}
release(){
  owned || return 1
  rm -f "$dir/live/$ns"
  if [[ -n ${1:-} ]]; then diagnose "$1"; fi
  cluster delete namespace --selector="$label=$K3S_SUITE_RUN" --field-selector="metadata.name=$ns" \
    --ignore-not-found --wait=false >&2 || { record_failure "namespace cleanup"; return 1; }
}
case "${1:-}" in
deploy)
  [[ ! -e "$dir/stop" && ! -e "$marker" && -s "${ADAPTER_K8S_PREBUILT_TARBALL:?}" ]]
  export K3S_WORKER_PID=$PPID
  K3S_WORKER_ID=$(worker_identity "$PPID")
  export K3S_WORKER_ID
  ns=$(printf '{"apiVersion":"v1","kind":"Namespace","metadata":{"generateName":"adapter-e2e-%s-","labels":{"%s":"%s"}}}' \
    "$K3S_SUITE_RUN" "$label" "$K3S_SUITE_RUN" | cluster create -f - -o 'jsonpath={.metadata.name}')
  [[ $ns =~ ^adapter-e2e-$K3S_SUITE_RUN-[a-z0-9]{5}$ ]] || exit 1
  printf '%s\n' "$(pwd -P)" > "$dir/live/$ns"
  trap 'release deployment' EXIT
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
  # Check ext_proc + TLS stats first. A suite that already drove verified
  # traffic (even if it crashed its own pool pods afterward) passes without
  # needing a /healthz nudge. Only probe /healthz when Envoy saw 0 new
  # messages since readiness (setup-only suites, exit code 3 from stats.cjs).
  stats_rc=0
  cluster -n "$ns" exec pool -c runtime -- node /config/stats.cjs helm || stats_rc=$?
  if [[ $stats_rc -eq 3 ]] &&
     [[ ${NEXT_TEST_DEPLOY_URL:-} =~ ^http://localhost:([0-9]{1,5})/?$ ]] &&
     curl -fsS --noproxy '*' --max-time 5 "http://127.0.0.1:${BASH_REMATCH[1]}/healthz" >/dev/null; then
    stats_rc=0
    cluster -n "$ns" exec pool -c runtime -- node /config/stats.cjs helm || stats_rc=$?
  fi
  if [[ $stats_rc -eq 0 ]]; then
    echo "$ns" >> "$dir/verified"
  else
    # Upstream logs and ignores cleanup hook failures. Propagate independently.
    record_failure "traffic verification"
    trap 'release traffic-verification' EXIT
    exit 1
  fi
  ;;
forward)
  ns=${K3S_TEST_NAMESPACE:?}
  owned || exit 1
  "${KUBECTL:-kubectl}" --context="$K3S_TEST_CONTEXT" --namespace="$ns" port-forward --address 127.0.0.1 pod/pool :8080 &
  pid=$!
  stop(){
    trap - TERM HUP INT EXIT
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
    if [[ ! -e "$dir/stop" ]] && owned; then
      record_failure "port-forward"
      release port-forward
    fi
  }
  trap stop TERM HUP INT EXIT
  # Never signal a PID from a file. This process owns the port-forward and
  # cleans up if a test worker disappears, even while other suites continue.
  worker=${K3S_WORKER_PID:-$PPID}
  identity=${K3S_WORKER_ID:-$(worker_identity "$worker")}
  while [[ ! -e "$dir/stop" ]] && owned && kill -0 "$pid" 2>/dev/null; do
    if ! current=$(worker_identity "$worker" 2>/dev/null) || [[ $current != "$identity" ]]; then
      echo "Fixture worker exited" >&2
      break
    fi
    sleep 1
  done
  ;;
*) exit 2 ;;
esac
