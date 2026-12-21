#!/usr/bin/env bash
# Separate pool-local lane. Keep every failure from the upstream runner and both hooks.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
(( $# <= 1 )) || { echo "Expected one fixture name or all" >&2; exit 2; }
id=${1-prerender-encoding}
if [[ $id == all ]]; then
  # Keep evidence for every fixture, including those after a failed runner.
  status=0
  for name in prerender-encoding metadata-streaming-parallel-routes rsc-contract expire-time; do
    bash "$here/e2e-reviewed.sh" "$name" || status=$?
  done
  exit "$status"
fi
plan=$(node "$here/e2e-reviewed.mjs" plan "$id")
read -r directory deployments assertions <<< "$plan"
root=$(dirname "$here")
workspace="$root/../.adapter-k8s-e2e"
sha=22ab07987c4de8e903097dd651c3a8ee99816a2a
: "${NEXTJS_DIR:?Set an isolated prepared v16.5.1 checkout}"
: "${ADAPTER_K8S_PREBUILT_TARBALL:?Set a frozen adapter tarball}"
NEXTJS_DIR=$(cd "$NEXTJS_DIR" && pwd -P)
export NEXTJS_DIR
# Match e2e-local.sh's prep shortcut. Never run its checkout/reset path on a private copy.
[[ -d "$NEXTJS_DIR/.git" && -d "$NEXTJS_DIR/node_modules" &&
   ! "$NEXTJS_DIR" -ef "$workspace/next.js" && ! "$NEXTJS_DIR" -ef "$workspace/next.js-k3s" &&
   $(git -C "$NEXTJS_DIR" rev-parse HEAD) == "$sha" &&
   $(cat "$workspace/.prep-done-15b61b4354b14b07") == "$sha" &&
   $(node -p 'process.versions.node.split(".")[0]') == 24 ]] ||
  { echo "Expected Node 24 and a private prepared v16.5.1 checkout" >&2; exit 2; }
exec 9>"$NEXTJS_DIR/.adapter-k3s-suite.lock"
flock -n 9 || { echo "Another suite owns this checkout" >&2; exit 2; }
git -C "$NEXTJS_DIR" diff --quiet HEAD -- run-tests.js test/lib test/get-test-filter.js test/deploy-tests-manifest.json ||
  { echo "Modified Next.js test harness" >&2; exit 2; }

mkdir -p "$root/reports"
run=$(mktemp -d "$root/reports/reviewed-XXXXXX")
echo "Reviewed lane evidence: $run"
cp "$ADAPTER_K8S_PREBUILT_TARBALL" "$run/adapter.tgz"
export ADAPTER_K8S_PREBUILT_TARBALL="$run/adapter.tgz"
fixture=$(mktemp -d "$NEXTJS_DIR/${directory%/*}/reviewed-XXXXXX")
trap 'rm -rf -- "$fixture"' EXIT
# git archive omits all untracked files, including stale .results.json from earlier runs.
git -C "$NEXTJS_DIR" archive "$sha:$directory" | tar -xf - -C "$fixture"
suite="${fixture#"$NEXTJS_DIR/"}/$id.test.ts"
node "$here/e2e-reviewed.mjs" prepare "$NEXTJS_DIR/$suite" "$id" > "$fixture/prepared"
mv "$fixture/prepared" "$NEXTJS_DIR/$suite"
printf 'next=%s\nnode=%s\ntopology=pool-local\nretries=0\nsuite=%s\n' "$sha" "$(node -v)" "$suite" > "$run/plan"
sha256sum "$run/adapter.tgz" "$NEXTJS_DIR/$suite" "$root/test/deploy-tests-manifest.adapter-k8s.json" \
  "$NEXTJS_DIR/test/deploy-tests-manifest.json" > "$run/inputs.sha256"

# Next 16.5.1 catches cleanup exceptions. Require independent successful hook receipts.
for action in deploy cleanup; do
  cat > "$run/$action" <<'HOOK'
#!/usr/bin/env bash
set -euo pipefail
action=$(basename "$0")
receipt="$(dirname "$0")/$action.receipt"
echo start >> "$receipt"
bash "$ADAPTER_DIR/scripts/e2e-$action.sh"
echo ok >> "$receipt"
HOOK
  chmod 700 "$run/$action"
done
unset NEXT_TEST_DEPLOY_URL NEXT_TEST_PROXY_ADDRESS NEXT_TEST_PROXY_IN_PROCESS NEXT_TEST_DEPLOY_TARGET_VERCEL K3S_TEST_FIXTURE
export NEXT_TEST_SKIP_RESULT_CACHE=1
export NEXT_TEST_DEPLOY_SCRIPT_PATH="$run/deploy" NEXT_TEST_CLEANUP_SCRIPT_PATH="$run/cleanup"
export NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH="$here/e2e-logs.sh" NEXT_TEST_RETRIES=0 NEXT_TEST_CONCURRENCY=1
export ADAPTER_K8S_PERSIST_SERVER_LOG="$run/server.log"
rc=0
bash "$here/e2e-local.sh" "^${suite//./\\.}$" v16.5.1 > "$run/runner.log" 2>&1 || rc=$?
echo "$rc" > "$run/runner.exit"
if [[ -f "$NEXTJS_DIR/$suite.results.json" ]]; then
  cp "$NEXTJS_DIR/$suite.results.json" "$run/suite.results.json"
fi
if (( rc != 0 )); then echo "Runner failed. See $run/runner.log" >&2; exit "$rc"; fi
expected=$(for ((i=0; i<deployments; i++)); do printf 'start\nok\n'; done)
for action in deploy cleanup; do
  [[ $(cat "$run/$action.receipt") == "$expected" ]] || { echo "Missing or invalid $action receipt" >&2; exit 1; }
done
sha256sum --check --status "$run/inputs.sha256"
node "$here/e2e-reviewed.mjs" verify "$run/suite.results.json" "$suite" "$id"
echo "$id passed (assertions $assertions, deployments $deployments)." | tee "$run/verdict"
