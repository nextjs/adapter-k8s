# Sourced by e2e-k3s-deploy.sh. Substitute a test NetworkPolicy and staged
# contexts without mutating the application chart or requiring a registry.
function install_fixture() (
  set -euo pipefail
  umask 077
  tls_dir="$(mktemp -d)"
  trap 'rm -f "$tls_dir/tls.key" "$tls_dir/tls.crt"; rmdir "$tls_dir"' EXIT
  chart_args=(fixture "$stage/chart" --namespace "$K3S_TEST_NAMESPACE" --kube-context "$K3S_TEST_CONTEXT" --set global.networkPolicy.strict=false)
  # Validate against installed CRDs without publishing a listener.
  helm template "${chart_args[@]}" | node "$assets/helm.mjs" routes |
    in_pod_namespace create --dry-run=server -f -
  routing_name="$(helm template "${chart_args[@]}" --show-only templates/routing-service-service.yaml | sed -n 's/^  name: //p')"
  [[ "$routing_name" =~ ^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$ ]]
  export K3S_TEST_CA="$tls_dir/tls.crt"
  openssl req -newkey rsa:2048 -nodes -x509 -days 1 -subj "/CN=$routing_name" \
    -addext "subjectAltName=DNS:$routing_name" -keyout "$tls_dir/tls.key" -out "$K3S_TEST_CA" 2>/dev/null
  in_pod_namespace create secret tls routing-tls --cert="$K3S_TEST_CA" --key="$tls_dir/tls.key"
  # Workloads wait for tar staging before starting their normal probes.
  helm install "${chart_args[@]}" --post-renderer "$assets/helm.mjs"
)

# A dropped exec stream can leave a partial tree, or lose just the reply
# after the init container has already published its success. Only a complete
# extraction can be renamed into the runtime subPath. Never unpack over it.
function upload_stage() {
  local pod=$1 archive=$2 entry=$3 exit_code attempt
  for attempt in 1 2; do
    if in_pod_namespace exec -i "$pod" -c stage -- sh -ec '
      if ! test -f "/stage/app/$1"; then
        tmp=$(mktemp -d /stage/upload.XXXXXX)
        cleanup(){ rm -rf -- "$tmp"; }
        trap cleanup EXIT
        tar -C "$tmp" -xzf -
        test -f "$tmp/$1"
        echo "Staged $1 directory (KiB): $(du -sk "$tmp" | cut -f1)"
        mv -T "$tmp" /stage/app
      fi
      touch /stage/ready
    ' sh "$entry" < "$archive"; then
      return 0
    fi
    sleep 2
    # The stage init command exits successfully only after seeing /stage/ready.
    exit_code=$(in_pod_namespace get "$pod" -o 'jsonpath={.status.initContainerStatuses[0].state.terminated.exitCode}') || return 1
    if [[ $exit_code == 0 ]]; then return 0; fi
    echo "Stage upload attempt $attempt failed for $pod" >&2
    if [[ -n $exit_code ]]; then break; fi
  done
  return 1
}

function stage_replicas() (
  local component="$1" context="$2" count="$3" names name entry=pool-server.cjs
  if [[ $component == routing-service ]]; then entry=routing-service.cjs; fi
  # Finish packing before starting the upload. A local tar error must never
  # look like a successful deployment of a partially generated context.
  # Keep `archive` non-local inside this subshell so the EXIT trap still sees
  # the path after `return 1` unwinds function-local bindings.
  archive=$(mktemp)
  trap 'rm -f -- "${archive:-}"' EXIT
  tar -C "$context" -czf "$archive" .
  local selector="app.kubernetes.io/component=$component"
  for _ in {1..40}; do
    names="$(in_pod_namespace get pods -l "$selector" -o name)"
    if [[ "$(printf '%s\n' "$names" | grep -c '^pod/')" == "$count" ]]; then break; fi
    sleep 1
  done
  [[ "$(printf '%s\n' "$names" | grep -c '^pod/')" == "$count" ]] || return 1
  for name in $names; do
    in_pod_namespace wait "$name" --for=jsonpath='{.status.initContainerStatuses[0].started}'=true --timeout=90s
    upload_stage "$name" "$archive" "$entry"
  done
  in_pod_namespace wait pods -l "$selector" --for=condition=Ready --timeout=90s
)

install_fixture >&2
in_pod_namespace wait pod/pool --for=condition=Ready --timeout=90s >&2
stage_replicas routing-service "$stage/routing-service/context" 1 >&2
stage_replicas default "$stage/pools/default/context" 2 >&2
# A persistent ClusterIP connection can hit the same backend on every request.
in_pod_namespace get pods -l app.kubernetes.io/component=default -o 'jsonpath={.items[*].status.podIP}' |
  in_pod_namespace exec -i pool -c runtime -- node /config/stats.cjs replicas >&2
