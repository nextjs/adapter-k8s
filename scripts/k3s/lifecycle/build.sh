v=$1
id=$(cat "$v.id")
build_images() (
for role in "$@"; do
  name="build-$v-$role"
  arg=
  files=(context)
  case "$role" in
    base)
      path=pool-base
      repo=pool-base
      files=(dependencies content fetch-cache)
      ;;
    routing) path=routing-service; repo=routing-service ;;
    pool|secondary)
      pool=default
      if [[ $role == secondary ]]; then pool=secondary; fi
      path=pools/$pool
      repo=nextjs-app-$pool
      if [[ $LAB_SECONDARY == 1 ]]; then
        arg="--build-arg=POOL_BASE_IMAGE=registry:5000/$ns/pool-base@$(cat "$v.base")"
      fi
      ;;
    *) exit 2 ;;
  esac
  k create -f - <<YAML
apiVersion: v1
kind: Pod
metadata: {name: $name, labels: {app: builder}}
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 600
  automountServiceAccountToken: false
  containers:
  - name: build
    image: gcr.io/kaniko-project/executor:v1.24.0-debug
    command: ["/busybox/sh","-c"]
    args:
      - |
        until test -f /workspace/ready; do sleep 1; done
        exec /kaniko/executor --context=dir:///workspace/src --dockerfile=/workspace/src/Dockerfile $arg --destination=registry:5000/$ns/$repo:$id --insecure-registry=registry:5000 --verbosity=warn --digest-file=/dev/termination-log
    resources: {requests: {cpu: 250m, memory: 256Mi}, limits: {cpu: "2", memory: 2Gi}}
    securityContext: {allowPrivilegeEscalation: false}
    volumeMounts: [{name: build, mountPath: /workspace}]
  volumes: [{name: build, emptyDir: {sizeLimit: 1Gi}}]
YAML
  k wait --for=condition=Ready "pod/$name" --timeout=120s
  tar -C ".k8s-adapter/output/$path" -czf - Dockerfile .dockerignore "${files[@]}" |k exec -i "$name" -- /busybox/sh -ec 'mkdir /workspace/src; tar -xzf - -C /workspace/src; touch /workspace/ready'
done
for role in "$@"; do
  name="build-$v-$role"
  k wait "pod/$name" --for=jsonpath='{.status.containerStatuses[0].state.terminated}' --timeout=360s
  if ! k wait "pod/$name" --for=jsonpath='{.status.phase}'=Succeeded --timeout=10s; then
    k logs "$name" --tail=4 >&2
    exit 1
  fi
  k get "pod/$name" -o jsonpath='{.status.containerStatuses[0].state.terminated.message}' > "$v.$role"
  grep -Eq '^sha256:[0-9a-f]{64}$' "$v.$role"
done
)

# Multi-pool adapters emit a common base and thin child Dockerfiles. Each
# Kaniko pod is isolated, so publish the base to the disposable registry first.
if [[ $LAB_SECONDARY == 1 ]]; then build_images base; fi
build_images "${roles[@]}"
