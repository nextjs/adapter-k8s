#!/usr/bin/env bash
# Multi-replica data plane only. One Helm install, Valkey and Envoy per
# deployment. Never share a release, hostname, namespace or result checkout.
set -euo pipefail
umask 077
if [[ $# -lt 2 || $# -gt 3 || $1 != k3s-lab || -z $2 || ! ${3:-1} =~ ^[1-4]$ ]]; then
  echo 'Usage: npm run test:e2e:k3s:suite -- k3s-lab <pattern|--full> [workers 1-4]' >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd -P)
root=$(dirname "$here")
source "$here/e2e-run-tmpdir.sh"
: "${ADAPTER_K8S_PREBUILT_TARBALL:?Set an absolute path to a frozen adapter tarball}"
: "${NEXTJS_DIR:?Set an isolated, prepared Next.js v16.5.1 checkout}"
[[ $ADAPTER_K8S_PREBUILT_TARBALL = /* && -s $ADAPTER_K8S_PREBUILT_TARBALL ]]
export NEXTJS_DIR
NEXTJS_DIR=$(cd "$NEXTJS_DIR" && pwd -P)
sha=22ab07987c4de8e903097dd651c3a8ee99816a2a
workspace="$root/../.adapter-k8s-e2e"
# Never let e2e-local.sh reset a shared checkout or rebuild Next for this run.
[[ -d "$NEXTJS_DIR/.git" && -d "$NEXTJS_DIR/test" && -d "$NEXTJS_DIR/node_modules" &&
   ! "$NEXTJS_DIR" -ef "$workspace/next.js" && $(git -C "$NEXTJS_DIR" rev-parse HEAD) == "$sha" &&
   $(cat "$workspace/.prep-done-15b61b4354b14b07") == "$sha" ]] ||
  { echo "Expected a private copy of the prepared v16.5.1 checkout" >&2; exit 2; }
for tool in "${KUBECTL:-kubectl}" helm openssl curl tar flock timeout; do command -v "$tool" >/dev/null; done
exec 9>"$NEXTJS_DIR/.adapter-k3s-suite.lock"
flock -n 9 || { echo "Another K3s run owns this checkout" >&2; exit 2; }
mkdir -p "$root/reports"
export K3S_SUITE_DIR K3S_SUITE_RUN
K3S_SUITE_DIR=$(mktemp -d "$root/reports/k3s-suite-XXXXXX")
K3S_SUITE_RUN=$(node -p 'require("node:crypto").randomBytes(16).toString("hex")')
echo "K3s suite evidence: $K3S_SUITE_DIR"
mkdir "$K3S_SUITE_DIR/live"
cp "$ADAPTER_K8S_PREBUILT_TARBALL" "$K3S_SUITE_DIR/adapter.tgz"
export ADAPTER_K8S_PREBUILT_TARBALL="$K3S_SUITE_DIR/adapter.tgz"
sha256sum "$ADAPTER_K8S_PREBUILT_TARBALL" | tee "$K3S_SUITE_DIR/adapter.sha256"
export K3S_TEST_CONTEXT=k3s-lab K3S_TEST_FIXTURE=helm HELM_KUBECONTEXT=k3s-lab
unset NEXT_TEST_DEPLOY_URL NEXT_TEST_PROXY_ADDRESS
export NEXT_TEST_CONCURRENCY="${3:-1}" NEXT_TEST_RETRIES="${NEXT_TEST_RETRIES:-0}" NEXT_E2E_TEST_TIMEOUT=600000
export NEXT_TEST_DEPLOY_SCRIPT_PATH="$K3S_SUITE_DIR/deploy" NEXT_TEST_CLEANUP_SCRIPT_PATH="$K3S_SUITE_DIR/cleanup"
export NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH="$here/e2e-logs.sh"
for action in deploy cleanup; do
  printf '#!/usr/bin/env bash\nexec bash "$ADAPTER_DIR/scripts/k3s/suite-fixture.sh" %s\n' "$action" > "$K3S_SUITE_DIR/$action"
  chmod 700 "$K3S_SUITE_DIR/$action"
done
export TMPDIR
TMPDIR=$(create_e2e_run_tmpdir "$workspace")
runner=
finish(){
  local rc=$?
  trap - EXIT INT TERM HUP
  set +e
  if [[ -n $runner ]]; then stop_e2e_children "$runner"; fi
  # A test timeout can skip the Next cleanup hook. Also catch an interrupted
  # create whose response never reached the caller. Only this random run label
  # is in scope. Keep failed cleanup visible even when Jest swallowed it.
  touch "$K3S_SUITE_DIR/stop"
  "${KUBECTL:-kubectl}" --context=k3s-lab --request-timeout=120s delete namespace \
    --selector="adapter-k8s.dev/suite=$K3S_SUITE_RUN" --ignore-not-found --timeout=100s || rc=1
  if compgen -G "$K3S_SUITE_DIR/live/*" >/dev/null; then
    echo "Fixture cleanup was skipped. Check $K3S_SUITE_DIR/live after the run sweep." >&2
    rc=1
  fi
  cleanup_e2e_run_tmpdir "$workspace" "$TMPDIR" "$root" || rc=1
  if [[ -e "$K3S_SUITE_DIR/failed" ]]; then
    cat "$K3S_SUITE_DIR/failed" >&2
    rc=1
  fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
pattern=$2
if [[ $pattern == --full ]]; then pattern=; fi
touch "$K3S_SUITE_DIR/.run-start"
if [[ -n $(find "$NEXTJS_DIR/test" -name '*.results.json' -newer "$K3S_SUITE_DIR/.run-start" -print -quit) ]]; then
  echo "Unexpected future-dated results in the Next checkout" >&2
  exit 1
fi
compgen -e | sort > "$K3S_SUITE_DIR/.env-baseline"
export ADAPTER_K8S_E2E_ENV_SNAPSHOT="$K3S_SUITE_DIR/.env-baseline"
cd "$root"
bash "$here/e2e-local.sh" "$pattern" v16.5.1 >"$K3S_SUITE_DIR/runner.log" 2>&1 &
runner=$!
rc=0
wait "$runner" || rc=$?
runner=
# Archive only this run's fresh results before the checkout is reused.
(cd "$NEXTJS_DIR"; find test -type f -name '*.results.json' -newer "$K3S_SUITE_DIR/.run-start" \
  -exec cp --parents -t "$K3S_SUITE_DIR" -- {} +)
NEXTJS_DIR="$K3S_SUITE_DIR" node "$here/e2e-aggregate-results.mjs" "$K3S_SUITE_DIR" | tee "$K3S_SUITE_DIR/summary"
[[ -s "$K3S_SUITE_DIR/verified" ]] || { echo "No verified K3s deployments" >&2; exit 1; }
exit "$rc"
