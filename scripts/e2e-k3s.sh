#!/usr/bin/env bash
# One fixture on an existing k3s cluster. Only the multi-pod mode needs Helm.
# Never infer a target from kubectl's current context.
set -euo pipefail
usage() {
  echo "Usage: npm run test:e2e:k3s -- <context> [rewrite|compression|revalidation|helm]" >&2
  exit 2
}
[[ $# -ge 1 && $# -le 2 && "$1" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]*$ ]] || usage
case "${2:-rewrite}" in
  rewrite|helm) suite=app-dir/proxy-prefix-rewrite-prefetch-loop/proxy-prefix-rewrite-prefetch-loop ;;
  compression) suite=compression/compression ;;
  revalidation) suite=app-dir/revalidation-sync-io/revalidation-sync-io ;;
  *) usage ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
export K3S_TEST_CONTEXT="$1"
export K3S_TEST_FIXTURE="${2:-rewrite}"
function cluster() { "${KUBECTL:-kubectl}" --context="$K3S_TEST_CONTEXT" --request-timeout=90s "$@"; }
ns="$(printf '%s\n' '{"apiVersion":"v1","kind":"Namespace","metadata":{"generateName":"adapter-e2e-"}}' |
  cluster create -f - -o 'jsonpath={.metadata.name}')"
[[ "$ns" =~ ^adapter-e2e-[a-z0-9]{5}$ ]] || exit 1
function cleanup() {
  cluster delete namespace "$ns" --ignore-not-found --timeout=80s || {
    echo "Cleanup failed for $K3S_TEST_CONTEXT/$ns" >&2
    exit 1
  }
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
echo "Temporary K3s namespace $K3S_TEST_CONTEXT/$ns"
export K3S_TEST_NAMESPACE="$ns" NEXT_TEST_CONCURRENCY=1 NEXT_TEST_RETRIES=0
export NEXT_TEST_DEPLOY_SCRIPT_PATH="$here/e2e-k3s-deploy.sh"
export NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH="$here/e2e-logs.sh"
export NEXT_TEST_CLEANUP_SCRIPT_PATH="$here/e2e-cleanup.sh"
result=0
bash "$here/e2e-local.sh" "test/e2e/$suite.test.ts" v16.5.1 || result=$?
# The pool can resolve locally, so a green browser test alone cannot prove
# the gRPC path was exercised. Require successful ext_proc responses too.
# Preserve the original suite failure even if deployment never created a pod.
if ! cluster -n "$ns" exec pool -c runtime -- node /config/stats.cjs "${2:-rewrite}"; then
  if [[ "$result" == 0 ]]; then result=1; fi
fi
exit "$result"
