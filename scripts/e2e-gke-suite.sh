#!/usr/bin/env bash
# Zonal GKE Standard runner for the multi-replica Next.js e2e suite (Option A).
# One Helm install, Valkey, Envoy, and two pool replicas per deployment namespace.
# Scales a dedicated worker node pool 0 -> N -> 0 (or creates/deletes an ephemeral
# cluster with --ephemeral), using an isolated temporary KUBECONFIG so ambient
# kubectl contexts are never mutated.
#
# Defaults to on-demand VMs (Spot saved ~$0.75 per 3.5h run in benchmarking while
# a single preemption caused 42/44 failures via Konnectivity "No agent available").
# Pass --spot to opt into Spot VMs when preemption noise is acceptable.
#
# Designed for local use now and thin GitHub Actions (WIF) wrapping later:
# every gcloud invocation is non-interactive (--quiet) with explicit --project
# and --location scoping, and existing clusters are refused unless labeled
# adapter-k8s-e2e=true.
set -euo pipefail
umask 077

usage() {
  cat >&2 <<'EOF'
Usage:
  scripts/e2e-gke-suite.sh bootstrap [options]
  scripts/e2e-gke-suite.sh run [options]
  scripts/e2e-gke-suite.sh destroy [options]

Commands:
  bootstrap   Create a $0-idle zonal GKE Standard suite cluster (0 nodes,
              Dataplane V2, Gateway API standard CRDs, label adapter-k8s-e2e=true)
              and a 0-node on-demand worker pool (or Spot with --spot). Idempotent.
  run         Wake the worker pool (0 -> N), run the Next.js e2e suite in isolated
              per-deployment namespaces, archive results, sweep namespaces, and
              scale the pool back to 0 on exit (even on failure or Ctrl-C).
              With --ephemeral, creates a temporary cluster and deletes it on exit.
  destroy     Delete a suite cluster carrying resource label adapter-k8s-e2e=true.

Options (flags override matching environment variables):
  --project <id>         GCP project ID (required; env: GCP_PROJECT)
  --zone <zone>          Zonal GKE location (default: us-central1-a; env: GCP_ZONE)
  --cluster <name>       GKE cluster name (default: adapter-k8s-e2e, or
                         adapter-e2e-<8hex> for --ephemeral; env: GKE_CLUSTER)
  --node-pool <name>     Worker node pool name (default: e2e-workers; env: GKE_NODE_POOL)
  --machine-type <type>  Node machine type (default: e2-standard-8; env: GKE_MACHINE_TYPE)
  --nodes <1-8>          Worker node count during run (default: 2; env: GKE_NODES)
  --disk-size <gb>       Boot disk size in GB (default: 50; env: GKE_DISK_SIZE)
  --spot                 Use Spot VMs instead of on-demand VMs (env: GKE_SPOT=1)
  --on-demand            Use on-demand VMs (default; env: GKE_SPOT=0)
  --ephemeral            (run) Create a throwaway cluster and delete it on exit
  --keep-nodes           (run) Leave the worker pool scaled up on exit (non-ephemeral only)
  --skip-scale           (run) Do not resize the pool on start/exit (for sharded CI matrices)
  --pattern <pat|--full> Next.js test pattern or --full (default: --full; env: SUITE_PATTERN)
  --group <i/n>          Shard index/total for --full runs (default: 1/1; env: TEST_GROUP)
  --workers <1-4>        Parallel Next.js test workers (default: 4; env: NEXT_TEST_CONCURRENCY)
  --retries <0-5>        Next.js test retries (default: 2; env: NEXT_TEST_RETRIES)
  --nextjs-ref <ref>     Pinned Next.js git ref (default: v16.5.1; env: NEXTJS_REF)
  --nextjs-dir <path>    Isolated Next.js checkout path (env: NEXTJS_DIR)
  --tarball <path>       Absolute path to prebuilt adapter tarball (env: ADAPTER_K8S_PREBUILT_TARBALL)
  --dry-run              Print validated commands and resolved config without executing
  -h, --help             Show this help
EOF
}

if [[ $# -lt 1 ]]; then
  usage
  exit 2
fi

case "$1" in
  -h|--help)
    usage
    exit 0
    ;;
  bootstrap|run|destroy)
    COMMAND="$1"
    shift
    ;;
  *)
    echo "Unknown command: $1" >&2
    usage
    exit 2
    ;;
esac

PROJECT="${GCP_PROJECT:-}"
ZONE="${GCP_ZONE:-us-central1-a}"
CLUSTER="${GKE_CLUSTER:-}"
CLUSTER_EXPLICIT=0
if [[ -n "$CLUSTER" ]]; then CLUSTER_EXPLICIT=1; fi
NODE_POOL="${GKE_NODE_POOL:-e2e-workers}"
MACHINE_TYPE="${GKE_MACHINE_TYPE:-e2-standard-8}"
NODES="${GKE_NODES:-2}"
DISK_SIZE="${GKE_DISK_SIZE:-50}"
SPOT="${GKE_SPOT:-0}"
EPHEMERAL=0
KEEP_NODES=0
SKIP_SCALE="${GKE_SKIP_SCALE:-0}"
PATTERN="${SUITE_PATTERN:---full}"
GROUP="${TEST_GROUP:-1/1}"
WORKERS="${NEXT_TEST_CONCURRENCY:-4}"
RETRIES="${NEXT_TEST_RETRIES:-2}"
NEXTJS_REF="${NEXTJS_REF:-v16.5.1}"
NEXTJS_DIR_ARG="${NEXTJS_DIR:-}"
TARBALL_ARG="${ADAPTER_K8S_PREBUILT_TARBALL:-}"
DRY_RUN=0
NODE_READY_TIMEOUT="${GKE_NODE_READY_TIMEOUT:-600}"
NODE_POLL_INTERVAL="${GKE_NODE_POLL_INTERVAL:-5}"

need_value() {
  if [[ $# -lt 2 || -z "$2" ]]; then
    echo "Option $1 requires a value" >&2
    exit 2
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)      need_value "$@"; PROJECT="$2"; shift 2 ;;
    --zone)         need_value "$@"; ZONE="$2"; shift 2 ;;
    --cluster)      need_value "$@"; CLUSTER="$2"; CLUSTER_EXPLICIT=1; shift 2 ;;
    --node-pool)    need_value "$@"; NODE_POOL="$2"; shift 2 ;;
    --machine-type) need_value "$@"; MACHINE_TYPE="$2"; shift 2 ;;
    --nodes)        need_value "$@"; NODES="$2"; shift 2 ;;
    --disk-size)    need_value "$@"; DISK_SIZE="$2"; shift 2 ;;
    --spot)         SPOT=1; shift ;;
    --on-demand)    SPOT=0; shift ;;
    --ephemeral)    EPHEMERAL=1; shift ;;
    --keep-nodes)   KEEP_NODES=1; shift ;;
    --skip-scale)   SKIP_SCALE=1; shift ;;
    --pattern)      need_value "$@"; PATTERN="$2"; shift 2 ;;
    --group)        need_value "$@"; GROUP="$2"; shift 2 ;;
    --workers)      need_value "$@"; WORKERS="$2"; shift 2 ;;
    --retries)      need_value "$@"; RETRIES="$2"; shift 2 ;;
    --nextjs-ref)   need_value "$@"; NEXTJS_REF="$2"; shift 2 ;;
    --nextjs-dir)   need_value "$@"; NEXTJS_DIR_ARG="$2"; shift 2 ;;
    --tarball)      need_value "$@"; TARBALL_ARG="$2"; shift 2 ;;
    --dry-run)      DRY_RUN=1; shift ;;
    -h|--help)      usage; exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 2
      ;;
  esac
done

# --- Strict input validation (validate at point of consumption) ---
if [[ -z "$PROJECT" ]]; then
  echo "ERROR: --project (or GCP_PROJECT) is required; never rely on ambient gcloud defaults." >&2
  exit 2
fi
if [[ ! "$PROJECT" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]]; then
  echo "ERROR: Invalid GCP project ID: $PROJECT" >&2
  exit 2
fi
# Require a zonal location (e.g. us-central1-a) so clusters stay single-zone
# (avoids 3x regional node multiplication and qualifies for GCP's free zonal credit).
if [[ ! "$ZONE" =~ ^[a-z]+-[a-z]+[0-9]-[a-z]$ ]]; then
  echo "ERROR: --zone must be a zonal GCP location (e.g. us-central1-a), got: $ZONE" >&2
  exit 2
fi
if [[ "$EPHEMERAL" -eq 1 && "$COMMAND" != "run" ]]; then
  echo "ERROR: --ephemeral is only valid with the 'run' command" >&2
  exit 2
fi
if [[ "$KEEP_NODES" -eq 1 && "$COMMAND" != "run" ]]; then
  echo "ERROR: --keep-nodes is only valid with the 'run' command" >&2
  exit 2
fi
if [[ "$SKIP_SCALE" != "0" && "$SKIP_SCALE" != "1" ]]; then
  echo "ERROR: GKE_SKIP_SCALE must be 0 or 1, got: $SKIP_SCALE" >&2
  exit 2
fi
if [[ "$SKIP_SCALE" -eq 1 && "$COMMAND" != "run" ]]; then
  echo "ERROR: --skip-scale is only valid with the 'run' command" >&2
  exit 2
fi
if [[ "$EPHEMERAL" -eq 1 && "$KEEP_NODES" -eq 1 ]]; then
  echo "ERROR: --ephemeral and --keep-nodes cannot be combined" >&2
  exit 2
fi
if [[ "$EPHEMERAL" -eq 1 && "$SKIP_SCALE" -eq 1 ]]; then
  echo "ERROR: --ephemeral and --skip-scale cannot be combined" >&2
  exit 2
fi

if [[ "$CLUSTER_EXPLICIT" -eq 0 ]]; then
  if [[ "$EPHEMERAL" -eq 1 ]]; then
    if [[ "$DRY_RUN" -eq 1 ]]; then
      CLUSTER="adapter-e2e-dryrun01"
    else
      CLUSTER="adapter-e2e-$(node -p 'require("node:crypto").randomBytes(4).toString("hex")')"
    fi
  else
    CLUSTER="adapter-k8s-e2e"
  fi
fi

if [[ ! "$CLUSTER" =~ ^[a-z][a-z0-9-]{0,39}$ ]]; then
  echo "ERROR: Invalid GKE cluster name: $CLUSTER" >&2
  exit 2
fi
if [[ ! "$NODE_POOL" =~ ^[a-z][a-z0-9-]{0,39}$ ]]; then
  echo "ERROR: Invalid GKE node pool name: $NODE_POOL" >&2
  exit 2
fi
if [[ ! "$MACHINE_TYPE" =~ ^[a-z0-9][a-z0-9-]{1,62}$ ]]; then
  echo "ERROR: Invalid GCE machine type: $MACHINE_TYPE" >&2
  exit 2
fi
if [[ ! "$NODES" =~ ^[1-8]$ ]]; then
  echo "ERROR: --nodes must be an integer between 1 and 8, got: $NODES" >&2
  exit 2
fi
if [[ ! "$DISK_SIZE" =~ ^[1-9][0-9]{1,3}$ ]]; then
  echo "ERROR: --disk-size must be a positive integer in GB (10-9999), got: $DISK_SIZE" >&2
  exit 2
fi
if [[ "$SPOT" != "0" && "$SPOT" != "1" ]]; then
  echo "ERROR: GKE_SPOT must be 0 or 1, got: $SPOT" >&2
  exit 2
fi
if [[ ! "$WORKERS" =~ ^[1-4]$ ]]; then
  echo "ERROR: --workers must be between 1 and 4 (higher values cause browser/image contention), got: $WORKERS" >&2
  exit 2
fi
if [[ ! "$GROUP" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]]; then
  echo "ERROR: --group must have the form <index>/<total> (e.g. 1/4), got: $GROUP" >&2
  exit 2
fi
if (( 10#${BASH_REMATCH[1]} > 10#${BASH_REMATCH[2]} )); then
  echo "ERROR: --group index (${BASH_REMATCH[1]}) cannot exceed total (${BASH_REMATCH[2]})" >&2
  exit 2
fi
if [[ ! "$RETRIES" =~ ^[0-5]$ ]]; then
  echo "ERROR: --retries must be between 0 and 5, got: $RETRIES" >&2
  exit 2
fi
if [[ -z "$NEXTJS_REF" || "$NEXTJS_REF" == -* || ! "$NEXTJS_REF" =~ ^[A-Za-z0-9._/-]+$ ]]; then
  echo "ERROR: Invalid --nextjs-ref: $NEXTJS_REF" >&2
  exit 2
fi
if [[ ! "$NODE_READY_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: Invalid GKE_NODE_READY_TIMEOUT: $NODE_READY_TIMEOUT" >&2
  exit 2
fi
if [[ ! "$NODE_POLL_INTERVAL" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  echo "ERROR: Invalid GKE_NODE_POLL_INTERVAL: $NODE_POLL_INTERVAL" >&2
  exit 2
fi
if [[ -n "$TARBALL_ARG" && "$DRY_RUN" -eq 0 ]]; then
  if [[ "$TARBALL_ARG" != /* || ! -s "$TARBALL_ARG" ]]; then
    echo "ERROR: --tarball must be an existing, non-empty absolute path: $TARBALL_ARG" >&2
    exit 2
  fi
fi

here=$(cd "$(dirname "$0")" && pwd -P)
root=$(dirname "$here")
workspace="$root/../.adapter-k8s-e2e"
GKE_CONTEXT="gke_${PROJECT}_${ZONE}_${CLUSTER}"
GCLOUD_BIN="${GCLOUD:-gcloud}"
KUBECTL_BIN="${KUBECTL:-kubectl}"

spot_args=()
if [[ "$SPOT" -eq 1 ]]; then
  spot_args=(--spot)
fi

print_cmd() {
  local arg
  printf '  '
  for arg in "$@"; do
    if [[ -n "$arg" && "$arg" =~ ^[A-Za-z0-9_./:=,@-]+$ ]]; then
      printf '%s ' "$arg"
    else
      printf '%q ' "$arg"
    fi
  done
  printf '\n'
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "=== GKE Standard E2E Suite Dry Run ==="
  echo "Command:      $COMMAND"
  echo "Project:      $PROJECT"
  echo "Zone:         $ZONE"
  echo "Cluster:      $CLUSTER"
  echo "Context:      $GKE_CONTEXT"
  echo "Node pool:    $NODE_POOL ($MACHINE_TYPE, nodes=$NODES, disk=${DISK_SIZE}GB, spot=$SPOT)"
  case "$COMMAND" in
    bootstrap)
      echo "Planned commands:"
      print_cmd "$GCLOUD_BIN" container clusters create "$CLUSTER" \
        "--project=$PROJECT" "--location=$ZONE" \
        --num-nodes=0 --enable-dataplane-v2 --gateway-api=standard \
        --logging=NONE --monitoring=NONE \
        --labels=adapter-k8s-e2e=true --quiet
      print_cmd "$GCLOUD_BIN" container node-pools create "$NODE_POOL" \
        "--cluster=$CLUSTER" "--project=$PROJECT" "--location=$ZONE" \
        "--machine-type=$MACHINE_TYPE" --num-nodes=0 \
        --disk-type=pd-balanced "--disk-size=$DISK_SIZE" \
        "${spot_args[@]}" --quiet
      ;;
    run)
      echo "Pattern:      $PATTERN"
      echo "Group:        $GROUP"
      echo "Workers:      $WORKERS"
      echo "Retries:      $RETRIES"
      echo "Next.js ref:  $NEXTJS_REF"
      echo "Ephemeral:    $EPHEMERAL"
      echo "Keep nodes:   $KEEP_NODES"
      echo "Skip scale:   $SKIP_SCALE"
      echo "Planned commands:"
      if [[ "$EPHEMERAL" -eq 1 ]]; then
        print_cmd "$GCLOUD_BIN" container clusters create "$CLUSTER" \
          "--project=$PROJECT" "--location=$ZONE" \
          --num-nodes=0 --enable-dataplane-v2 --gateway-api=standard \
          --logging=NONE --monitoring=NONE \
          --labels=adapter-k8s-e2e=true,adapter-k8s-ephemeral=true --quiet
        print_cmd "$GCLOUD_BIN" container node-pools create "$NODE_POOL" \
          "--cluster=$CLUSTER" "--project=$PROJECT" "--location=$ZONE" \
          "--machine-type=$MACHINE_TYPE" "--num-nodes=$NODES" \
          --disk-type=pd-balanced "--disk-size=$DISK_SIZE" \
          "${spot_args[@]}" --quiet
      else
        print_cmd "$GCLOUD_BIN" container clusters describe "$CLUSTER" \
          "--project=$PROJECT" "--location=$ZONE" \
          "--format=value(resourceLabels.adapter-k8s-e2e,status)" --quiet
        print_cmd "$GCLOUD_BIN" container node-pools describe "$NODE_POOL" \
          "--cluster=$CLUSTER" "--project=$PROJECT" "--location=$ZONE" \
          "--format=value(status)" --quiet
        if [[ "$SKIP_SCALE" -eq 0 ]]; then
          print_cmd "$GCLOUD_BIN" container clusters resize "$CLUSTER" \
            "--project=$PROJECT" "--location=$ZONE" \
            "--node-pool=$NODE_POOL" "--num-nodes=$NODES" --quiet
        fi
      fi
      print_cmd "$GCLOUD_BIN" container clusters get-credentials "$CLUSTER" \
        "--project=$PROJECT" "--location=$ZONE" --quiet
      print_cmd "$KUBECTL_BIN" "--context=$GKE_CONTEXT" get crd \
        gateways.gateway.networking.k8s.io httproutes.gateway.networking.k8s.io
      print_cmd bash "$here/e2e-local.sh" "$([[ $PATTERN == --full ]] && echo "" || echo "$PATTERN")" "$NEXTJS_REF" "$GROUP"
      if [[ "$EPHEMERAL" -eq 1 ]]; then
        print_cmd "$GCLOUD_BIN" container clusters delete "$CLUSTER" \
          "--project=$PROJECT" "--location=$ZONE" --quiet
      elif [[ "$KEEP_NODES" -eq 0 && "$SKIP_SCALE" -eq 0 ]]; then
        print_cmd "$GCLOUD_BIN" container clusters resize "$CLUSTER" \
          "--project=$PROJECT" "--location=$ZONE" \
          "--node-pool=$NODE_POOL" --num-nodes=0 --quiet
      fi
      ;;
    destroy)
      echo "Planned commands:"
      print_cmd "$GCLOUD_BIN" container clusters describe "$CLUSTER" \
        "--project=$PROJECT" "--location=$ZONE" \
        "--format=value(resourceLabels.adapter-k8s-e2e,status)" --quiet
      print_cmd "$GCLOUD_BIN" container clusters delete "$CLUSTER" \
        "--project=$PROJECT" "--location=$ZONE" --quiet
      ;;
  esac
  exit 0
fi

# Verify required tooling before touching cloud resources.
require_tools() {
  local tool
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 || {
      echo "ERROR: Required tool not found on PATH: $tool" >&2
      exit 1
    }
  done
}

# Verify a cluster exists and carries the dedicated adapter-k8s-e2e=true label.
# Refuses to modify, scale, or delete any cluster lacking that explicit opt-in label.
assert_e2e_cluster() {
  local desc label_val status_val
  if ! desc=$("$GCLOUD_BIN" container clusters describe "$CLUSTER" \
      "--project=$PROJECT" "--location=$ZONE" \
      "--format=value(resourceLabels.adapter-k8s-e2e,status)" --quiet); then
    echo "ERROR: Could not describe GKE cluster $CLUSTER in $PROJECT/$ZONE" >&2
    return 1
  fi
  IFS=$'\t' read -r label_val status_val <<<"$desc"
  if [[ "$label_val" != "true" ]]; then
    echo "ERROR: Refusing to touch GKE cluster '$CLUSTER' ($PROJECT/$ZONE): missing GCP resource label adapter-k8s-e2e=true." >&2
    echo "Use 'scripts/e2e-gke-suite.sh bootstrap' to create a dedicated suite cluster." >&2
    return 1
  fi
  echo "Verified e2e cluster $CLUSTER ($PROJECT/$ZONE, status=${status_val:-UNKNOWN})"
}

# --- Subcommand: bootstrap ---
if [[ "$COMMAND" == "bootstrap" ]]; then
  require_tools "$GCLOUD_BIN"
  if desc=$("$GCLOUD_BIN" container clusters describe "$CLUSTER" \
      "--project=$PROJECT" "--location=$ZONE" \
      "--format=value(resourceLabels.adapter-k8s-e2e,status)" --quiet 2>/dev/null); then
    IFS=$'\t' read -r label_val _ <<<"$desc"
    if [[ "$label_val" != "true" ]]; then
      echo "ERROR: Cluster '$CLUSTER' already exists in $PROJECT/$ZONE without label adapter-k8s-e2e=true." >&2
      exit 1
    fi
    echo "Cluster $CLUSTER already exists and is labeled adapter-k8s-e2e=true."
  else
    echo "Creating zero-idle zonal GKE Standard suite cluster $CLUSTER ($PROJECT/$ZONE)..."
    "$GCLOUD_BIN" container clusters create "$CLUSTER" \
      "--project=$PROJECT" "--location=$ZONE" \
      --num-nodes=0 \
      --enable-dataplane-v2 \
      --gateway-api=standard \
      --logging=NONE \
      --monitoring=NONE \
      --labels=adapter-k8s-e2e=true \
      --quiet
  fi

  if "$GCLOUD_BIN" container node-pools describe "$NODE_POOL" \
      "--cluster=$CLUSTER" "--project=$PROJECT" "--location=$ZONE" \
      "--format=value(status)" --quiet >/dev/null 2>&1; then
    echo "Node pool $NODE_POOL already exists in cluster $CLUSTER."
  else
    echo "Creating 0-node worker pool $NODE_POOL ($MACHINE_TYPE, spot=$SPOT)..."
    "$GCLOUD_BIN" container node-pools create "$NODE_POOL" \
      "--cluster=$CLUSTER" "--project=$PROJECT" "--location=$ZONE" \
      "--machine-type=$MACHINE_TYPE" \
      --num-nodes=0 \
      --disk-type=pd-balanced \
      "--disk-size=$DISK_SIZE" \
      "${spot_args[@]}" \
      --quiet
  fi

  echo "Bootstrap complete. Idle compute nodes: 0. Run a suite with:"
  echo "  npm run test:e2e:gke:suite -- run --project $PROJECT --zone $ZONE --cluster $CLUSTER --node-pool $NODE_POOL"
  exit 0
fi

# --- Subcommand: destroy ---
if [[ "$COMMAND" == "destroy" ]]; then
  require_tools "$GCLOUD_BIN"
  assert_e2e_cluster
  echo "Deleting GKE suite cluster $CLUSTER ($PROJECT/$ZONE)..."
  "$GCLOUD_BIN" container clusters delete "$CLUSTER" \
    "--project=$PROJECT" "--location=$ZONE" --quiet
  echo "Deleted cluster $CLUSTER."
  exit 0
fi

# --- Subcommand: run ---
require_tools "$GCLOUD_BIN" "$KUBECTL_BIN" helm openssl curl tar flock timeout node npm
# Verify kubectl actually executes (catches broken version-manager shims before scaling GKE nodes).
if ! "$KUBECTL_BIN" version --client >/dev/null 2>&1; then
  echo "ERROR: '$KUBECTL_BIN version --client' failed. Set KUBECTL to a working kubectl binary." >&2
  exit 1
fi
# shellcheck source=./e2e-run-tmpdir.sh
source "$here/e2e-run-tmpdir.sh"

# Validate existing cluster + node pool up front before building/packing.
if [[ "$EPHEMERAL" -eq 0 ]]; then
  assert_e2e_cluster
  if ! "$GCLOUD_BIN" container node-pools describe "$NODE_POOL" \
      "--cluster=$CLUSTER" "--project=$PROJECT" "--location=$ZONE" \
      "--format=value(status)" --quiet >/dev/null; then
    echo "ERROR: Node pool '$NODE_POOL' not found in cluster '$CLUSTER' ($PROJECT/$ZONE)." >&2
    exit 1
  fi
fi

# Prepare isolated Next.js checkout path (never share the bare local checkout).
mkdir -p "$workspace"
if [[ -n "$NEXTJS_DIR_ARG" ]]; then
  mkdir -p "$NEXTJS_DIR_ARG"
  NEXTJS_DIR=$(cd "$NEXTJS_DIR_ARG" && pwd -P)
else
  mkdir -p "$workspace/next.js-gke"
  NEXTJS_DIR=$(cd "$workspace/next.js-gke" && pwd -P)
fi
if [[ -d "$workspace/next.js" && "$NEXTJS_DIR" -ef "$workspace/next.js" ]]; then
  echo "ERROR: Refusing to share $workspace/next.js with e2e-local.sh; use an isolated NEXTJS_DIR." >&2
  exit 2
fi
export NEXTJS_DIR
exec 9>"$NEXTJS_DIR/.adapter-gke-suite.lock"
flock -n 9 || { echo "ERROR: Another GKE suite run owns $NEXTJS_DIR" >&2; exit 2; }

mkdir -p "$root/reports"
export K3S_SUITE_DIR K3S_SUITE_RUN
K3S_SUITE_DIR=$(mktemp -d "$root/reports/gke-suite-XXXXXX")
K3S_SUITE_RUN=$(node -p 'require("node:crypto").randomBytes(16).toString("hex")')
echo "GKE suite evidence: $K3S_SUITE_DIR"
mkdir "$K3S_SUITE_DIR/live"

# Freeze or build+pack the adapter tarball ONCE before scaling up any GKE nodes,
# so a build failure costs $0 in cloud compute and deploys never rebuild.
if [[ -n "$TARBALL_ARG" ]]; then
  cp "$TARBALL_ARG" "$K3S_SUITE_DIR/adapter.tgz"
else
  echo "Building and packing adapter tarball once before scaling GKE nodes..."
  (
    cd "$root"
    npm run build >&2
    pack_dir=$(mktemp -d "$K3S_SUITE_DIR/pack-XXXXXX")
    trap 'rm -rf "$pack_dir"' EXIT
    pack_json=$(npm pack --json --ignore-scripts --pack-destination "$pack_dir")
    tar_name=$(node -e 'process.stdout.write(JSON.parse(process.argv[1])[0].filename)' "$pack_json")
    mv "$pack_dir/$tar_name" "$K3S_SUITE_DIR/adapter.tgz"
  )
fi
export ADAPTER_K8S_PREBUILT_TARBALL="$K3S_SUITE_DIR/adapter.tgz"
sha256sum "$ADAPTER_K8S_PREBUILT_TARBALL" | tee "$K3S_SUITE_DIR/adapter.sha256"

# Isolated kubeconfig inside the evidence dir (always removed on exit).
SUITE_KUBECONFIG="$K3S_SUITE_DIR/kubeconfig"
export KUBECONFIG="$SUITE_KUBECONFIG"
export K3S_TEST_CONTEXT="$GKE_CONTEXT"
export HELM_KUBECONTEXT="$GKE_CONTEXT"
export K3S_TEST_FIXTURE=helm
unset NEXT_TEST_DEPLOY_URL NEXT_TEST_PROXY_ADDRESS
export NEXT_TEST_CONCURRENCY="$WORKERS"
export NEXT_TEST_RETRIES="$RETRIES"
export NEXT_E2E_TEST_TIMEOUT="${NEXT_E2E_TEST_TIMEOUT:-600000}"
export NEXT_TEST_DEPLOY_SCRIPT_PATH="$K3S_SUITE_DIR/deploy"
export NEXT_TEST_CLEANUP_SCRIPT_PATH="$K3S_SUITE_DIR/cleanup"
export NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH="$here/e2e-logs.sh"
for action in deploy cleanup; do
  printf '#!/usr/bin/env bash\nexec bash "$ADAPTER_DIR/scripts/k3s/suite-fixture.sh" %s\n' "$action" > "$K3S_SUITE_DIR/$action"
  chmod 700 "$K3S_SUITE_DIR/$action"
done

export TMPDIR
TMPDIR=$(create_e2e_run_tmpdir "$workspace")

runner=
kubeconfig_ready=0
scaled_up=0
ephemeral_created=0

finish() {
  local rc=$?
  trap - EXIT INT TERM HUP
  set +e
  if [[ -n "$runner" ]]; then
    stop_e2e_children "$runner"
  fi
  touch "$K3S_SUITE_DIR/stop"
  if [[ "$kubeconfig_ready" -eq 1 && -f "$SUITE_KUBECONFIG" ]]; then
    KUBECONFIG="$SUITE_KUBECONFIG" "$KUBECTL_BIN" --context="$GKE_CONTEXT" \
      --request-timeout=120s delete namespace \
      --selector="adapter-k8s.dev/suite=$K3S_SUITE_RUN" \
      --ignore-not-found --timeout=100s || rc=1
  fi
  if compgen -G "$K3S_SUITE_DIR/live/*" >/dev/null; then
    echo "Fixture cleanup was skipped. Check $K3S_SUITE_DIR/live after the run sweep." >&2
    rc=1
  fi
  cleanup_e2e_run_tmpdir "$workspace" "$TMPDIR" "$root" || rc=1
  if [[ -e "$K3S_SUITE_DIR/failed" ]]; then
    cat "$K3S_SUITE_DIR/failed" >&2
    rc=1
  fi
  if [[ "$ephemeral_created" -eq 1 ]]; then
    echo "Deleting ephemeral GKE cluster $CLUSTER ($PROJECT/$ZONE)..." >&2
    "$GCLOUD_BIN" container clusters delete "$CLUSTER" \
      "--project=$PROJECT" "--location=$ZONE" --quiet || rc=1
  elif [[ "$scaled_up" -eq 1 ]]; then
    if [[ "$KEEP_NODES" -eq 1 ]]; then
      echo "WARNING: --keep-nodes was set; leaving $NODE_POOL scaled up in $CLUSTER ($PROJECT/$ZONE)." >&2
      echo "Scale back to 0 when done:" >&2
      echo "  gcloud container clusters resize $CLUSTER --project=$PROJECT --location=$ZONE --node-pool=$NODE_POOL --num-nodes=0 --quiet" >&2
    else
      echo "Scaling GKE node pool $NODE_POOL back to 0 in $CLUSTER ($PROJECT/$ZONE)..." >&2
      "$GCLOUD_BIN" container clusters resize "$CLUSTER" \
        "--project=$PROJECT" "--location=$ZONE" \
        "--node-pool=$NODE_POOL" --num-nodes=0 --quiet || rc=1
    fi
  fi
  # Never leave credentials, kubeconfig, or gke-gcloud-auth-plugin OAuth token
  # caches inside reports/ where CI archives artifacts.
  rm -f "$SUITE_KUBECONFIG" "$K3S_SUITE_DIR"/gke_gcloud_auth_plugin_cache*
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# --- Wake or create GKE compute ---
if [[ "$EPHEMERAL" -eq 1 ]]; then
  ephemeral_created=1
  echo "Creating ephemeral zonal GKE Standard cluster $CLUSTER ($PROJECT/$ZONE)..."
  "$GCLOUD_BIN" container clusters create "$CLUSTER" \
    "--project=$PROJECT" "--location=$ZONE" \
    --num-nodes=0 \
    --enable-dataplane-v2 \
    --gateway-api=standard \
    --logging=NONE \
    --monitoring=NONE \
    --labels=adapter-k8s-e2e=true,adapter-k8s-ephemeral=true \
    --quiet
  echo "Creating worker pool $NODE_POOL ($NODES x $MACHINE_TYPE, spot=$SPOT)..."
  "$GCLOUD_BIN" container node-pools create "$NODE_POOL" \
    "--cluster=$CLUSTER" "--project=$PROJECT" "--location=$ZONE" \
    "--machine-type=$MACHINE_TYPE" \
    "--num-nodes=$NODES" \
    --disk-type=pd-balanced \
    "--disk-size=$DISK_SIZE" \
    "${spot_args[@]}" \
    --quiet
elif [[ "$SKIP_SCALE" -eq 0 ]]; then
  scaled_up=1
  echo "Scaling GKE node pool $NODE_POOL to $NODES node(s) in $CLUSTER ($PROJECT/$ZONE)..."
  "$GCLOUD_BIN" container clusters resize "$CLUSTER" \
    "--project=$PROJECT" "--location=$ZONE" \
    "--node-pool=$NODE_POOL" "--num-nodes=$NODES" --quiet
else
  echo "Skipping GKE node pool resize (--skip-scale); expecting at least $NODES Ready node(s) in $NODE_POOL."
fi

# Fetch credentials into the isolated temporary kubeconfig.
KUBECONFIG="$SUITE_KUBECONFIG" "$GCLOUD_BIN" container clusters get-credentials "$CLUSTER" \
  "--project=$PROJECT" "--location=$ZONE" --quiet
chmod 600 "$SUITE_KUBECONFIG"
kubeconfig_ready=1

actual_context=$(KUBECONFIG="$SUITE_KUBECONFIG" "$KUBECTL_BIN" config current-context)
if [[ "$actual_context" != "$GKE_CONTEXT" ]]; then
  echo "ERROR: Expected kubeconfig context '$GKE_CONTEXT', got '$actual_context'" >&2
  exit 1
fi

# Wait until all requested pool nodes are Ready before launching tests.
wait_for_pool_nodes() {
  local deadline=$((SECONDS + NODE_READY_TIMEOUT))
  local ready_count=0
  echo "Waiting up to ${NODE_READY_TIMEOUT}s for $NODES Ready node(s) in pool $NODE_POOL..."
  while :; do
    ready_count=$(
      KUBECONFIG="$SUITE_KUBECONFIG" "$KUBECTL_BIN" --context="$GKE_CONTEXT" \
        --request-timeout=30s get nodes \
        -l "cloud.google.com/gke-nodepool=$NODE_POOL" \
        -o 'jsonpath={range .items[*]}{range .status.conditions[?(@.type=="Ready")]}{.status}{"\n"}{end}{end}' \
        2>/dev/null | grep -c '^True$' || true
    )
    if [[ "$ready_count" -ge "$NODES" ]]; then
      echo "Pool $NODE_POOL has $ready_count/$NODES Ready node(s)."
      return 0
    fi
    if [[ "$SECONDS" -ge "$deadline" ]]; then
      echo "ERROR: Timed out waiting for $NODES Ready node(s) in pool $NODE_POOL (saw $ready_count)." >&2
      return 1
    fi
    sleep "$NODE_POLL_INTERVAL"
  done
}
wait_for_pool_nodes

# Verify Gateway API CRDs are installed (needed by deploy-helm.sh --dry-run=server).
if ! KUBECONFIG="$SUITE_KUBECONFIG" "$KUBECTL_BIN" --context="$GKE_CONTEXT" \
    --request-timeout=30s get crd \
    gateways.gateway.networking.k8s.io httproutes.gateway.networking.k8s.io >/dev/null; then
  echo "ERROR: Gateway API v1 CRDs (Gateway, HTTPRoute) are missing on $CLUSTER." >&2
  echo "Enable them with --gateway-api=standard or create the cluster via 'bootstrap'." >&2
  exit 1
fi

suite_pattern="$PATTERN"
if [[ "$suite_pattern" == "--full" ]]; then suite_pattern=; fi

touch "$K3S_SUITE_DIR/.run-start"
if [[ -d "$NEXTJS_DIR/test" ]] &&
   [[ -n $(find "$NEXTJS_DIR/test" -name '*.results.json' -newer "$K3S_SUITE_DIR/.run-start" -print -quit) ]]; then
  echo "ERROR: Unexpected future-dated results in $NEXTJS_DIR/test" >&2
  exit 1
fi

compgen -e | sort > "$K3S_SUITE_DIR/.env-baseline"
export ADAPTER_K8S_E2E_ENV_SNAPSHOT="$K3S_SUITE_DIR/.env-baseline"

cd "$root"
bash "$here/e2e-local.sh" "$suite_pattern" "$NEXTJS_REF" "$GROUP" >"$K3S_SUITE_DIR/runner.log" 2>&1 &
runner=$!
rc=0
wait "$runner" || rc=$?
runner=

# Archive only this run's fresh results before the checkout is reused.
if [[ -d "$NEXTJS_DIR/test" ]]; then
  (
    cd "$NEXTJS_DIR"
    find test -type f -name '*.results.json' -newer "$K3S_SUITE_DIR/.run-start" \
      -exec cp --parents -t "$K3S_SUITE_DIR" -- {} +
  )
fi
summary=$(NEXTJS_DIR="$K3S_SUITE_DIR" node "$here/e2e-aggregate-results.mjs" "$K3S_SUITE_DIR" | tee "$K3S_SUITE_DIR/summary")
printf '%s\n' "$summary"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    printf 'evidence_dir=%s\n' "$K3S_SUITE_DIR"
    printf 'summary=%s\n' "$summary"
  } >> "$GITHUB_OUTPUT"
fi
[[ -s "$K3S_SUITE_DIR/verified" ]] || { echo "No verified GKE deployments" >&2; exit 1; }
exit "$rc"
