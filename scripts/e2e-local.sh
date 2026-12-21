#!/usr/bin/env bash
set -euo pipefail

# Run a Next.js e2e deploy test locally.
#
# Usage:
#   ./scripts/e2e-local.sh [test-pattern] [nextjs-ref]
#
# Examples:
#   ./scripts/e2e-local.sh
#   ./scripts/e2e-local.sh "test/e2e/app-dir/app/index.test.ts"
#   ./scripts/e2e-local.sh "app-dir/app-static" canary

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ADAPTER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=./e2e-lock.sh
source "${SCRIPT_DIR}/e2e-lock.sh"
# shellcheck source=./e2e-next-checkout.sh
source "${SCRIPT_DIR}/e2e-next-checkout.sh"
# Keep the Next.js checkout outside the adapter repo so npm/package-lock.json
# here cannot influence workspace or bundler root detection in the Next.js repo.
WORKSPACE="${ADAPTER_DIR}/../.adapter-k8s-e2e"
NEXTJS_DIR="${NEXTJS_DIR:-${WORKSPACE}/next.js}"
TEST_PATTERN="${1:-}"
NEXTJS_REF="${2:-v16.3.0-canary.97}"
TEST_GROUP="${3:-1/1}"

# The build/CLI surface supports Node 20, but this harness boots the emitted pool runtime. That
# runtime deliberately targets Node 24 (`process.getBuiltinModule` and Node-24 regex syntax are
# both used by the pinned Next release). Failing once here is much cheaper and clearer than
# building every fixture and reporting a wall of identical runtime parse failures.
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "ERROR: the adapter e2e serving runtime requires Node >=24 (found $(node --version))." >&2
  echo "Run this suite under Node 24; Node 20 remains covered by the build/CLI compatibility lane." >&2
  exit 1
fi
# Match upstream CI (.github/workflows/integration_tests_reusable.yml `num_retries: 2`) so
# our pass/fail numbers are comparable to Next's own. This was 0 while the adapter still had
# ~1000 failures — retrying a wall of real failures only burned wall-clock. Now that the
# residual count is small, retries filter deploy-casualty and browser-timing flake instead.
# CAVEAT: retries also MASK genuinely intermittent failures (upstream's own
# cache-components-allow-otel-spans TODO notes its failure "is masked in CI because of the
# built-in jest retry"). When comparing runs, grep the run log for `finished on retry [1-9]`
# to see what only passed on a retry, and use `--retries 0` when hunting a specific flake.
TEST_RETRIES="${NEXT_TEST_RETRIES:-2}"
# 4 is the measured sweet spot for this class of machine, and the concurrency of every
# recorded baseline run. 1 (the old default) turns a ~17-minute full run into ~10 hours;
# 16 was measured (2026-07-28) to produce ~205 CONTENTION failures — images decoding to
# naturalWidth=0, `_next/image` 503s, Playwright websocket ECONNREFUSED — concentrated in
# browser-heavy suites. If you change this, re-derive the failure baseline first.
CONCURRENCY="${NEXT_TEST_CONCURRENCY:-4}"
ADAPTER_MANIFEST="${ADAPTER_DIR}/test/deploy-tests-manifest.adapter-k8s.json"
NEXT_TEST_FILTERS="test/deploy-tests-manifest.json"

if [ -f "$ADAPTER_MANIFEST" ]; then
  NEXT_TEST_FILTERS="${NEXT_TEST_FILTERS},${ADAPTER_MANIFEST}"
fi

echo "=== Next.js Adapter K8s E2E Test Runner ==="
echo "Adapter:  ${ADAPTER_DIR}"
echo "Workspace: ${WORKSPACE}"
echo "Next.js:  ${NEXTJS_DIR} (ref: ${NEXTJS_REF})"
echo "Test:     ${TEST_PATTERN:-filtered deploy suite}"
echo "Group:    ${TEST_GROUP}"
echo "Retries:  ${TEST_RETRIES}"
echo "Concurrency: ${CONCURRENCY}"
echo ""

# --- 1-3. Prepare the shared Next.js checkout (clone/fetch, build, playwright) ---
# The checkout is SHARED MUTABLE STATE across concurrent lanes. The lane driver staggers
# lane 1, but then releases the remaining lanes simultaneously — and five concurrent preps
# race git (`shallow.lock`: mass-failed 16 of 24 groups in the first full 6-lane run) and
# pnpm's virtual store. Double-checked stamp + an atomic directory lock: the stamp records the prepped commit
# for THIS ref, so post-prep lanes skip without touching the lock at all, and racers
# serialize then re-check before doing any work.
PREP_REF_KEY="$(
  node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(process.argv[1]).digest("hex").slice(0, 16))' \
    "$NEXTJS_REF"
)"
PREP_STAMP="${WORKSPACE}/.prep-done-${PREP_REF_KEY}"
PREP_LOCK_DIR="${WORKSPACE}/.prep.lock.d"
prep_lock_acquired=0
release_prep_lock() {
  if [ "$prep_lock_acquired" -eq 1 ]; then
    e2e_lock_release "$PREP_LOCK_DIR"
    prep_lock_acquired=0
  fi
}
prep_needed() {
  [ -f "$PREP_STAMP" ] || return 0
  [ -d "$NEXTJS_DIR/.git" ] || return 0
  local head
  head=$(git -C "$NEXTJS_DIR" rev-parse HEAD 2>/dev/null) || return 0
  [ "$head" = "$(cat "$PREP_STAMP")" ] || return 0
  return 1
}
run_prep() {
  if [ -e "$NEXTJS_DIR/.git" ]; then
    echo "Fetching Next.js ref ${NEXTJS_REF}..."
  else
    echo "Initializing Next.js checkout..."
    mkdir -p "$WORKSPACE"
  fi
  e2e_next_checkout_ref "$NEXTJS_DIR" https://github.com/vercel/next.js.git "$NEXTJS_REF" 25

  echo "Building Next.js..."
  cd "$NEXTJS_DIR"
  if ! command -v pnpm >/dev/null 2>&1; then
    corepack enable
  fi
  pnpm install
  pnpm build
  pnpm install

  echo "Installing Playwright..."
  if [ "${E2E_PLAYWRIGHT_WITH_DEPS:-0}" = "1" ]; then
    pnpm playwright install --with-deps chromium
  else
    pnpm playwright install chromium
  fi

  git -C "$NEXTJS_DIR" rev-parse HEAD > "$PREP_STAMP"
}
if prep_needed; then
  mkdir -p "$WORKSPACE"
  # A full first checkout build can be slow. The shared helper recovers both dead-owner and
  # interrupted ownerless locks without relying on Linux-only `stat` or `flock`.
  if ! e2e_lock_acquire "$PREP_LOCK_DIR" 1800 60; then
    echo "Timed out waiting for Next.js preparation lock: ${PREP_LOCK_DIR}" >&2
    exit 1
  fi
  prep_lock_acquired=1
  trap release_prep_lock EXIT
  if prep_needed; then
    run_prep
  else
    echo "Next.js checkout already prepared (another lane finished it while we waited)"
  fi
  release_prep_lock
  trap - EXIT
else
  echo "Next.js checkout already prepared for ${NEXTJS_REF} — skipping fetch/build"
fi
cd "$NEXTJS_DIR"

# --- 4. Build + pack the adapter ONCE for the whole run ---
# Every deploy then installs this exact tarball (the ADAPTER_K8S_PREBUILT_TARBALL fast
# path in e2e-deploy.sh). Without it, EVERY deploy rebuilds + repacks the adapter behind
# a serializing lock — the "why is the suite taking hours" footgun. A caller-provided
# tarball is respected and the build skipped (that is how to A/B a specific artifact).
if [ -z "${ADAPTER_K8S_PREBUILT_TARBALL:-}" ]; then
  echo "Building adapter..."
  cd "$ADAPTER_DIR"
  npm run build
  RUN_PACK_DIR="$(mktemp -d /tmp/adapter-k8s-run-pack-XXXXXX)"
  trap 'rm -rf "$RUN_PACK_DIR"' EXIT
  PACK_JSON="$(npm pack --json --ignore-scripts --pack-destination "$RUN_PACK_DIR")"
  ADAPTER_K8S_PREBUILT_TARBALL="$RUN_PACK_DIR/$(
    node -e "console.log(JSON.parse(process.argv[1])[0].filename)" "$PACK_JSON"
  )"
fi
export ADAPTER_K8S_PREBUILT_TARBALL
echo "Adapter tarball (packed once, reused by every deploy): ${ADAPTER_K8S_PREBUILT_TARBALL}"
cd "$ADAPTER_DIR"

# --- 5. Make scripts executable ---
chmod +x scripts/e2e-deploy.sh scripts/e2e-logs.sh scripts/e2e-cleanup.sh

# --- 6. Run tests ---
echo ""
echo "Running tests..."
cd "$NEXTJS_DIR"

export NEXT_TEST_MODE=deploy
# Identify as an adapter run. Canary uses this to skip tests it disables for Turbopack adapters
# (e.g. middleware-rewrites via `skipDeployment: isAdapterTest && isTurbopackTest`), and the harness
# gates its immutable-assets reporting on it. Without it we wrongly run+fail upstream-disabled tests.
export NEXT_ENABLE_ADAPTER=1
# Covers deploy + test, since createNext() runs inside the suite's beforeAll hook. 240s is
# right for a local pool start; a real-cluster deploy (image push + rollout + LB program)
# blows through it, and the failure looks like "14 tests failed" rather than "the deploy
# was still running". Overridable so the cluster topology can raise it.
export NEXT_E2E_TEST_TIMEOUT="${NEXT_E2E_TEST_TIMEOUT:-240000}"
export ADAPTER_DIR="$ADAPTER_DIR"
export IS_TURBOPACK_TEST=1
export NEXT_TEST_JOB=1
export NEXT_TELEMETRY_DISABLED=1
# Topology selection. Defaulting keeps the local pool server as the canonical bare run while
# allowing the Kubernetes wrapper to select its deploy, logs, and cleanup scripts.
export NEXT_TEST_DEPLOY_SCRIPT_PATH="${NEXT_TEST_DEPLOY_SCRIPT_PATH:-${ADAPTER_DIR}/scripts/e2e-deploy.sh}"
export NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH="${NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH:-${ADAPTER_DIR}/scripts/e2e-logs.sh}"
export NEXT_TEST_CLEANUP_SCRIPT_PATH="${NEXT_TEST_CLEANUP_SCRIPT_PATH:-${ADAPTER_DIR}/scripts/e2e-cleanup.sh}"
# Relative paths are how package.json spells these; the harness runs them from the
# Next.js checkout, where a relative path resolves to the wrong tree (or nothing).
for _var in NEXT_TEST_DEPLOY_SCRIPT_PATH NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH NEXT_TEST_CLEANUP_SCRIPT_PATH; do
  _val="${!_var}"
  case "$_val" in
    /*) ;;
    *) export "$_var=${ADAPTER_DIR}/${_val}" ;;
  esac
  [ -f "${!_var}" ] || { echo "ERROR: ${_var} does not exist: ${!_var}" >&2; exit 1; }
done
# Pool-local topology runs bare pool-server without an Envoy sidecar; keep Envoy-dependent
# suites (such as compression) active for Kubernetes / K3s runs.
POOL_LOCAL_MANIFEST="${ADAPTER_DIR}/test/deploy-tests-manifest.adapter-k8s.pool-local.json"
if [[ "$NEXT_TEST_DEPLOY_SCRIPT_PATH" == "$ADAPTER_DIR/scripts/e2e-deploy.sh" ]] && [ -f "$POOL_LOCAL_MANIFEST" ]; then
  NEXT_TEST_FILTERS="${NEXT_TEST_FILTERS},${POOL_LOCAL_MANIFEST}"
fi
K3S_MANIFEST="${ADAPTER_DIR}/test/deploy-tests-manifest.adapter-k8s.k3s.json"
if [[ "${K3S_TEST_FIXTURE:-}" == "helm" && -n "${K3S_SUITE_DIR:-}" ]] && [ -f "$K3S_MANIFEST" ]; then
  NEXT_TEST_FILTERS="${NEXT_TEST_FILTERS},${K3S_MANIFEST}"
fi
export NEXT_EXTERNAL_TESTS_FILTERS="$NEXT_TEST_FILTERS"
# Next 16.5.1+ captures deploy-script stderr directly into `_cliOutput` (next-deploy.ts
# `throwDeploymentError`). Only dump `.adapter-deploy.log` to stdout on failure for older
# Next.js harnesses that drop stderr.
if [ -z "${ADAPTER_K8S_E2E_DUMP_DEPLOY_LOG_ON_EXIT:-}" ]; then
  if grep -q 'throwDeploymentError' test/lib/next-modes/next-deploy.ts 2>/dev/null; then
    export ADAPTER_K8S_E2E_DUMP_DEPLOY_LOG_ON_EXIT=0
  else
    export ADAPTER_K8S_E2E_DUMP_DEPLOY_LOG_ON_EXIT=1
  fi
fi
echo "Topology:  ${NEXT_TEST_DEPLOY_SCRIPT_PATH}"

runner=(node)
_gke_ctx_re='^gke_[a-z][a-z0-9-]{4,28}[a-z0-9]_[a-z]+-[a-z]+[0-9](-[a-z])?_[a-z][a-z0-9-]{0,39}$'
_is_cluster_suite_ctx=0
if [[ ${K3S_TEST_CONTEXT:-} == k3s-lab ]]; then
  _is_cluster_suite_ctx=1
elif [[ ${K3S_TEST_CONTEXT:-} =~ $_gke_ctx_re && -n ${K3S_SUITE_DIR:-} && ${KUBECONFIG:-} == "${K3S_SUITE_DIR}/kubeconfig" ]]; then
  _is_cluster_suite_ctx=1
fi
if [[ "$NEXT_TEST_DEPLOY_SCRIPT_PATH" == "$ADAPTER_DIR/scripts/e2e-deploy.sh" ||
      ( $_is_cluster_suite_ctx -eq 1 && ${K3S_TEST_FIXTURE:-} == helm &&
        -n ${K3S_SUITE_DIR:-} && "$NEXT_TEST_DEPLOY_SCRIPT_PATH" == "${K3S_SUITE_DIR:-}/deploy" ) ]] &&
    grep -q 'public async getRuntimeLogs' test/lib/next-modes/next-deploy.ts; then
  runner+=(--require "$SCRIPT_DIR/e2e-jest-runner.cjs")
fi
if [ -n "$TEST_PATTERN" ]; then
  "${runner[@]}" run-tests.js --test-pattern "$TEST_PATTERN" --retries "$TEST_RETRIES" -c "$CONCURRENCY" --debug
else
  "${runner[@]}" run-tests.js --timings -g "$TEST_GROUP" --retries "$TEST_RETRIES" -c "$CONCURRENCY" --type e2e
fi
