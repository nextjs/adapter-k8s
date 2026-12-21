#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $# -ge 1 && $# -le 2 && "$1" == k3s-lab && "${2:-}" =~ ^(cache|cache-standby|portable|stall-pool|stall-routing|stall-partial|stall-secondary)?$ ]] || { echo "Expected k3s-lab [cache|cache-standby|portable|stall-pool|stall-routing|stall-partial|stall-secondary]" >&2; exit 2; }
export LAB_ROUTING=native LAB_SECONDARY=0 LAB_CACHE=0 LAB_STANDBY=0
if [[ ${2:-} == cache* ]]; then export LAB_CACHE=1; fi
if [[ ${2:-} == cache-standby ]]; then export LAB_STANDBY=1; fi
roles=(pool routing)
pools=(default)
if [[ ${2:-} == stall-secondary ]]; then
  export LAB_SECONDARY=1
  roles+=(secondary)
  pools+=(secondary)
fi
if [[ ${2:-} == portable ]]; then
  export LAB_ROUTING=portable
  roles=(pool)
fi
export LAB_CONTEXT="$1" NEXT_TELEMETRY_DISABLED=1
root=$(cd "$(dirname "$0")/../.." && pwd)
assets=$root/scripts/k3s/lifecycle
# Keep the same binary for the CLI, including under version-manager shims.
kubectl_path=${KUBECTL:-$(command -v kubectl)}
[[ "$kubectl_path" = /* && -x "$kubectl_path" ]]
for tool in helm crane curl openssl node tar; do command -v "$tool" >/dev/null; done
cluster(){ "$kubectl_path" --context="$LAB_CONTEXT" "$@"; }
k(){ cluster -n "$ns" "$@"; }
export LAB_UID
LAB_UID=$(cluster get ns kube-system -o jsonpath='{.metadata.uid}')
[[ -n "$LAB_UID" ]]
cluster wait gatewayclass/adapter-lab --for=condition=Accepted --timeout=30s
[[ $(cluster get gatewayclass adapter-lab -o jsonpath='{.spec.controllerName}') == adapter-k8s.dev/lab-gateway ]] ||
  { echo "Unexpected adapter-lab controller" >&2; exit 1; }
mkdir -p "$root/reports"
temp=$(mktemp -d)
work=$(mktemp -d "$root/reports/lifecycle-XXXXXX")
ns=
pids=()
cleanup(){
  local result=$?
  trap - EXIT
  set +e
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null; done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null; done
  if [[ "$ns" =~ ^adapter-cli-[a-z0-9]{5}$ ]]; then
    k delete gateway probe-gateway --ignore-not-found --timeout=75s || result=1
    cluster delete ns "$ns" --ignore-not-found --timeout=300s || result=1
  fi
  cd "$root"
  rm -rf -- "$temp" "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$temp/bin"
ln -s "$kubectl_path" "$temp/bin/kubectl"
export PATH="$temp/bin:$PATH"
# A context-only overlay also pins the CLI's unqualified kubectl/Helm subprocesses.
printf 'apiVersion: v1\nkind: Config\ncurrent-context: %s\n' "$LAB_CONTEXT" > "$temp/context"
export KUBECONFIG="$temp/context:${KUBECONFIG:-$HOME/.kube/config}" HELM_KUBECONTEXT="$LAB_CONTEXT"
[[ $(kubectl config current-context) == "$LAB_CONTEXT" ]]
ns=$(echo '{"apiVersion":"v1","kind":"Namespace","metadata":{"generateName":"adapter-cli-"}}' |cluster create -f - -o jsonpath='{.metadata.name}')
[[ "$ns" =~ ^adapter-cli-[a-z0-9]{5}$ ]]
echo "Temporary namespace $ns"
cluster label namespace "$ns" adapter-k8s.dev/gateway=lab
cd "$work"
mkdir -p app/lab .k8s-adapter
cp "$assets/"{adapter.config.mjs,next.config.mjs,proxy.js} .
echo '{"private":true,"type":"module"}' > package.json
openssl req -newkey rsa:2048 -nodes -x509 -days 1 -subj /CN=next.lab.test -addext subjectAltName=DNS:next.lab.test -keyout "$temp/key" -out "$temp/ca" 2>/dev/null
k create secret tls lab-cert --cert="$temp/ca" --key="$temp/key"
k create -f "$assets/counter.yaml"
k wait pod/counter --for=condition=Ready --timeout=100s
if [[ $LAB_CACHE == 1 ]]; then
  k create -f "$assets/cache.yaml"
  k wait pod/lab-cache --for=condition=Ready --timeout=100s
  mkdir -p app/product
  cp "$assets/product.js" app/product/route.js
fi
k create -f "$assets/registry.yaml"
k wait pod/registry --for=condition=Ready --timeout=100s
forward(){
  local namespace=$1 target=$2 port=$3
  kubectl --context="$LAB_CONTEXT" -n "$namespace" port-forward --address 127.0.0.1 "$target" ":$port" >"$temp/$port" 2>&1 &
  pids+=("$!")
  for _ in {1..50}; do
    bound=$(sed -n 's/^Forwarding from 127.0.0.1:\([0-9]*\) .*/\1/p' "$temp/$port"|head -1)
    [[ -n "$bound" ]] && return
    sleep 0.2
  done
  return 1
}
forward "$ns" pod/registry 5000
registry=127.0.0.1:$bound/$ns
sed "s/PORT_NUMBER/$bound/" "$assets/relay.yaml" | k create -f -
k rollout status daemonset/relay --timeout=120s
# The lab hostname is served through the Gateway only. No public DNS record is provisioned.
echo "{\"namespace\":\"$ns\",\"releaseName\":\"probe\",\"containerRegistry\":\"$registry\",\"hosts\":[]}" >.k8s-adapter/infrastructure.json
build() (
  local v=$1
  echo "export const dynamic='force-dynamic'; export function GET(){return Response.json({version:'$v',build:process.env.NEXT_BUILD_ID,pod:process.env.HOSTNAME},{headers:{'Cache-Control':'no-store'}})}" >app/lab/route.js
  if [[ $LAB_SECONDARY == 1 ]]; then
    mkdir -p app/secondary
    cp app/lab/route.js app/secondary/route.js
  fi
  node "$root/node_modules/next/dist/bin/next" build
  # Retention sets deploymentId, for which Next writes a constant to .next/BUILD_ID.
  node -p 'require("./.k8s-adapter/output/build-metadata.json").buildId' > "$v.id"
  source "$assets/build.sh" "$v"
)
cli(){ node "$root/dist/cli.cjs" "$@"; }
verify(){
  if [[ $LAB_ROUTING == portable ]]; then
    local routing
    routing=$(k get deployment probe-routing-service --ignore-not-found -o name)
    [[ -z "$routing" ]] || return 1
  else
    k rollout status deployment/probe-routing-service --timeout=240s
  fi
  local pool services=(svc/probe-origin)
  for pool in "${pools[@]}"; do
    services+=("svc/probe-$pool")
    k rollout status "deployment/probe-$pool-$(cat "$1.id")" --timeout=240s
    # Old pods may still be draining. Check the intended replica count instead.
    if [[ -n "$2" ]]; then
      k wait "deployment/probe-$pool-$(cat "$2.id")" --for=jsonpath='{.spec.replicas}'="$LAB_STANDBY" --timeout=30s
    fi
  done
  k get cm/probe-adapter-state "${services[@]}" -o json >"$temp/state"
  k get pods -l app.kubernetes.io/name=probe -o json >"$temp/pods"
  node -e 'const r=p=>JSON.parse(require("node:fs").readFileSync(p)).items;console.log(JSON.stringify({items:[...r(process.argv[1]),...r(process.argv[2])]}))' "$temp/state" "$temp/pods" |
    node "$assets/../rollout.mjs" "$1" "$2" "$registry"
  k wait gateway/probe-gateway --for=condition=Programmed --timeout=120s
  k get gateway,httproute,envoyextensionpolicy,clienttrafficpolicy -o json |node "$assets/../check-gateway.mjs" probe "$LAB_ROUTING"
}
build blue
cli deploy --skip-build --skip-push
verify blue ""
build green
proxy=$(cluster -n adapter-eg-system get svc -l "gateway.envoyproxy.io/owning-gateway-namespace=$ns,gateway.envoyproxy.io/owning-gateway-name=probe-gateway" -o name)
[[ "$proxy" == service/envoy-* && "$proxy" != *$'\n'* ]]
forward adapter-eg-system "$proxy" 443
node "$assets/monitor.mjs" "$bound" "$temp/ca" "$temp/stop" >"$temp/samples" &
monitor=$!
pids+=("$monitor")
sample(){
  local start attempt retries=40 pattern="^$1 "
  if [[ $LAB_ROUTING == native && ${2:-} != mixed ]]; then
    # Kubelet projection is asynchronous. Verify native dispatch resumes after
    # each commit instead of crediting a permanent fallback to the pool.
    retries=300
    pattern="^$1 .* edge$"
  fi
  start=$(wc -l < "$temp/samples")
  for ((attempt=0;attempt<retries;attempt++)); do
    kill -0 "$monitor" || return 1
    if (( $(wc -l < "$temp/samples") >= start+10 )) && [[ $(tail -10 "$temp/samples" |grep -c "$pattern") == 10 ]]; then return 0; fi
    sleep 0.5
  done
  tail -10 "$temp/samples" >&2
  return 1
}
# Reject an unrelated failure (e.g. Helm or a CLI preflight) even if blue
# stayed available. Retry the unmodified chart with exactly the same images.
stall_rollout(){
  local mode=$1 green chart target pool=default
  green=$(cat green.id)
  if [[ $mode == stall-secondary ]]; then pool=secondary; fi
  chart=.k8s-adapter/output/chart/templates/$pool-deployment.yaml
  target=probe-$pool-$green
  if [[ $mode == stall-routing || $mode == stall-partial ]]; then
    chart=.k8s-adapter/output/chart/templates/routing-service-deployment.yaml
    target=probe-routing-service
  fi
  cp .k8s-adapter/state.json "$temp/blue-state"
  cp "$chart" "$temp/healthy"
  node --input-type=module - "$assets/../rollout.mjs" "$chart" "$mode" "$green" <<'JS'
import {readFileSync,writeFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
const [modulePath,chart,mode,green]=process.argv.slice(2);
const {injectRolloutFault}=await import(pathToFileURL(modulePath));
writeFileSync(chart,injectRolloutFault(readFileSync(chart,"utf8"),mode,green));
JS
  echo "Injecting $mode into $target"
  cli deploy --skip-build --skip-push >"$temp/failed" 2>&1 &
  local deploy_pid=$!
  pids+=("$deploy_pid")
  if [[ $mode == stall-partial ]]; then
    local first= selector="app.kubernetes.io/component=routing-service,app.kubernetes.io/version=$green"
    for _ in {1..80}; do
      first=$(k get pod -l "$selector" -o jsonpath='{.items[*].metadata.name}')
      [[ -z $first ]] || break
      sleep 0.5
    done
    [[ $first == probe-routing-service-* && $first != *" "* ]]
    k wait "pod/$first" --for=condition=ContainersReady=False --timeout=20s
    k wait "deployment/probe-default-$green" --for=jsonpath='{.status.readyReplicas}'=2 --timeout=35s
    k exec "$first" -c routing-service -- node -e 'require("node:fs").writeFileSync("/tmp/lab-ready","1")'
    k wait "pod/$first" --for=condition=Ready --timeout=30s
    for _ in {1..90}; do
      if [[ $(k get pod -l "$selector" -o name |wc -l) -ge 2 ]]; then break; fi
      sleep 1
    done
    k get pods -l "$selector" -o json | node -e '
      const pods=JSON.parse(require("node:fs").readFileSync(0)).items.filter(p=>!p.metadata.deletionTimestamp);
      if(pods.length<2 || pods.filter(p=>p.status.conditions.some(c=>c.type==="Ready"&&c.status==="True")).length!==1)process.exit(1)'
    sample blue mixed
    echo "Observed one ready green routing replica and healthy green app with blue serving"
  fi
  if wait "$deploy_pid"; then
    echo "Unexpected promotion of unready green" >&2
    return 1
  fi
  unset 'pids[-1]'
  cp "$temp/healthy" "$chart"
  grep -F "deployment \"$target\" exceeded its progress deadline" "$temp/failed" ||
    { echo "CLI failed without the expected rollout deadline" >&2; return 1; }
  if [[ $mode == stall-pool || $mode == stall-secondary ]]; then
    k get "deployment/$target" -o json > "$temp/stalled"
    k get pods -l "app.kubernetes.io/component=$pool,app.kubernetes.io/version=$green" -o json > "$temp/blocked"
    node --input-type=module - "$assets/../rollout.mjs" "$temp/stalled" "$temp/blocked" "$green" "$pool" <<'JS'
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
const [modulePath,deploy,pods,id,pool]=process.argv.slice(2);
const {checkStalledPool}=await import(pathToFileURL(modulePath));
const read=p=>JSON.parse(readFileSync(p,"utf8"));
checkStalledPool(read(deploy),read(pods).items,id,pool);
JS
  elif [[ $mode == stall-routing ]]; then
    # Recovery removes the broken ReplicaSet's pods. The pull failure events
    # identify the exact injected digest even after those pods have terminated.
    k get events --field-selector reason=Failed -o jsonpath='{range .items[*]}{.message}{"\n"}{end}' |
      grep -F "Failed to pull image \"$registry/routing-service@sha256:$(printf '%064d' 0)\"" >/dev/null
  fi
  if [[ $mode == stall-routing || $mode == stall-partial || $mode == stall-secondary ]]; then
    k rollout status "deployment/probe-default-$green" --timeout=30s
  fi
  cmp "$temp/blue-state" .k8s-adapter/state.json
  verify blue ""
  sample blue
  awk '$1!="blue" {exit 1}' "$temp/samples"
  echo "Confirmed $mode, blue state and routing restored. Retrying green."
}
product_request(){
  curl --fail-with-body --silent --show-error --noproxy '*' --max-time 20 --cacert "$temp/ca" \
    --connect-to "next.lab.test::127.0.0.1:$bound" -X "$1" "https://next.lab.test/product${2:-}"
}
standby_request(){
  k exec "deployment/probe-default-$(cat blue.id)" -c pool-server -- node -e '
    fetch("http://127.0.0.1:3000/product",{method:process.argv[1],signal:AbortSignal.timeout(10000)})
      .then(async r=>{if(!r.ok)throw Error(String(r.status));console.log(await r.text())})' "$1"
}
check_product(){
  # The very first response after a switch must be current. Never retry a stale one.
  local nonce
  nonce=$(product_request GET "${3:-}" | node "$assets/cache-check.mjs" GET "$1" "$2")
  product_request GET "${3:-}" | node "$assets/cache-check.mjs" GET "$1" "$2" "$nonce" >/dev/null
  echo "Verified $1 product${3:-} revision $2 on first read and cache hit"
}
sample blue
if [[ $LAB_CACHE == 1 ]]; then check_product blue 1; fi
if [[ ${2:-} == stall-* ]]; then stall_rollout "$2"; fi
cli deploy --skip-build --skip-push
verify green blue
sample green
if [[ $LAB_CACHE == 1 ]]; then
  check_product green 1
  if [[ $LAB_STANDBY == 1 ]]; then
    # Target the retained process directly. This tests invalidation separately from
    # the browser's Server Action routing protocol and does not change public selectors.
    standby_request POST | node "$assets/cache-check.mjs" POST blue 2
    check_product green 2
    # Rewarm blue before the active mutation so the reverse check cannot pass on a cold cache.
    nonce=$(standby_request GET | node "$assets/cache-check.mjs" GET blue 2)
    standby_request GET | node "$assets/cache-check.mjs" GET blue 2 "$nonce" >/dev/null
  fi
  revision=$((2 + LAB_STANDBY))
  # A second cache key holds an older value across a real Next.js invalidation.
  # The request already in flight may finish with that value, but may not cache it.
  product_request GET '?held' > "$temp/held" &
  held=$!
  pids+=("$held")
  k exec pod/counter -- node -e '
    (async()=>{
      for(let i=0;i<40;i++){
        const response=await fetch("http://127.0.0.1:8090/pending",{signal:AbortSignal.timeout(1000)})
        if(await response.text()==="true")return
        await new Promise(r=>setTimeout(r,100))
      }
      throw Error("no pending product read")
    })()'
  product_request POST | node "$assets/cache-check.mjs" POST green "$revision"
  check_product green "$revision"
  k exec pod/counter -- node -e '
    fetch("http://127.0.0.1:8090/release",{method:"POST",signal:AbortSignal.timeout(1000)})
      .then(r=>{if(r.status!==204)throw Error(String(r.status))})'
  wait "$held"
  unset 'pids[-1]'
  node "$assets/cache-check.mjs" GET green "$((revision - 1))" < "$temp/held" >/dev/null
  check_product green "$revision" '?held'
fi
cli rollback
verify blue green
sample blue
if [[ $LAB_CACHE == 1 ]]; then check_product blue "$revision"; fi
touch "$temp/stop"
wait "$monitor"
unset 'pids[-1]'
k logs counter >"$temp/events"
node --input-type=module - "$assets/executions.mjs" "$temp/samples" "$temp/events" <<'JS'
import {readFileSync} from "node:fs";
const [modulePath,samples,events]=process.argv.slice(2);
const {summarize,checkPhases}=await import(modulePath);
const responses=readFileSync(samples,"utf8");
console.log("Blue -> green -> blue samples by pool",checkPhases(responses,process.env.LAB_SECONDARY==="1"));
const counts=summarize(responses,readFileSync(events,"utf8").trim().split("\n"));
console.log("Middleware executions by request",counts);
if(process.env.LAB_ROUTING==="native" && (!counts.pool || !counts.edge)) throw new Error("Expected both local deferral and native dispatch");
if(counts.repeated) throw new Error("Repeated middleware execution within one tier");
if(process.env.LAB_ROUTING==="portable" && (counts.edge || counts.both || !counts.pool)) throw new Error("Expected only pool middleware in portable mode");
JS
