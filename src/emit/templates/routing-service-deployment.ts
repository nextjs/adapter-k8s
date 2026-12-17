import { retentionEnv, retentionMount, retentionVolume } from "./retention.js";
import {
  sanitizeK8sName,
  assertSafeBuildId,
  assertSafeImageRegistry,
  assertSafeNodeArchitecture,
  assertSafeQuantity,
  assertSafeReleaseName,
  assertSafeTelemetryProviderName,
  UNCONFIGURED_IMAGE_REGISTRY,
  routingManifestSnapshotName as routingManifestSnapshotNameFor,
  routingServiceResourceNames,
  renderImagePullSecrets,
  renderUserEnvBlocks,
  escapeHelmActions,
} from "./utils.js";
import type { EnvValue, EnvFromSource } from "../../types.js";
import {
  assertSafeImageDigest,
  MIN_READY_SECONDS,
  PRESTOP_DRAIN_SECONDS,
  READINESS_PROBE_FAILURE_THRESHOLD,
  READINESS_PROBE_PERIOD_SECONDS,
  STARTUP_PROBE_FAILURE_THRESHOLD,
  STARTUP_PROBE_PERIOD_SECONDS,
  TERMINATION_GRACE_SECONDS,
} from "./deployment.js";
import { renderInternalSecretEnv } from "./internal-secret.js";
import type { TargetArchitecture } from "../../target-platform.js";

export interface RoutingServiceResources {
  cpu?: string;
  memory?: string;
  cpuLimit?: string;
  memoryLimit?: string;
}

/**
 * N70. Routing-tier defaults, sized for the cluster type this adapter actually creates.
 *
 * The old comment claimed "a full core of burst headroom" (250m request / 1000m limit).
 * That is false on the default cluster type: `init` defaults `autopilot = true`, and per
 * "Resource requests in Autopilot"
 * (https://docs.cloud.google.com/kubernetes-engine/docs/concepts/autopilot-resource-requests)
 * on a cluster that does not support bursting "GKE sets the `limits` equal to the
 * `requests`" — so the REQUEST is the ceiling and the headroom does not exist. A
 * CPU-bound, single-threaded ext_proc server pinned at 250m under load blows past its 4 s
 * handler budget / the 5 s GCP callout deadline, and the callout policy is fail-CLOSED
 * whenever the app has middleware, i.e. 500s rather than degradation.
 *
 * Same page: the minimum memory request on a general-purpose Autopilot cluster without
 * bursting is 512 MiB, so the old 256Mi was silently rewritten and the HPA's 70% CPU
 * target was computed against a request the operator never chose. The memory:CPU ratio
 * must also stay between 1:1 and 1:6.5 (GiB per vCPU): 500m + 512Mi sits exactly at 1:1.
 *
 * Requests are therefore EQUAL to limits by default, which makes the emitted spec mean
 * the same thing on Autopilot and on Standard. An operator who wants burst on a Standard
 * cluster sets `routingService.resources.cpuLimit` explicitly.
 */
export const DEFAULT_ROUTING_RESOURCES = {
  cpu: "500m",
  memory: "512Mi",
} as const;

export function renderRoutingServiceDeployment({
  releaseName,
  buildId,
  imageRegistry,
  resources,
  failOpen,
  requestTimeoutMs,
  imageDigest,
  transport = "tls",
  env,
  envFrom,
  deploymentId,
  retention = false,
  providerName,
  nodeArchitecture = "amd64",
  pullSecrets,
}: {
  releaseName: string;
  buildId: string;
  imageRegistry: string;
  resources?: RoutingServiceResources;
  /**
   * S26. ext_proc listener transport. GKE's callout arrives from Google's frontend over TLS;
   * an in-cluster Envoy Gateway dials plain h2c unless a BackendTLSPolicy says otherwise.
   * Stated explicitly because a mismatch is invisible: the health server stays green on :8081
   * while every callout fails. TLS file paths are configured only for TLS transport.
   */
  transport?: "tls" | "h2c";
  /** GCP callout-failure policy mirrored to the server: false = fail-closed (500). */
  failOpen?: boolean;
  requestTimeoutMs?: number;
  /** N72. Immutable digest for the routing image; see renderDeployment's `imageDigest`. */
  imageDigest?: string;
  /** User-supplied runtime environment (top-level config; NODE middleware reads it here). */
  env?: Record<string, EnvValue>;
  envFrom?: EnvFromSource[];
  /** next.config `deploymentId` — see renderDeployment; node middleware runs here. */
  deploymentId?: string;
  retention?: boolean;
  /** Routing target component stamped onto adapter-owned OTEL signals. */
  providerName?: string;
  nodeArchitecture?: TargetArchitecture;
  /** `imagePullSecrets` names — see renderDeployment's `pullSecrets` (same pattern). */
  pullSecrets?: string[];
}): string {
  // Sanitize at the point of consumption (AGENTS.md) — this template splices all three
  // into resource names, a quoted image reference, and `value: "…"` env scalars.
  assertSafeReleaseName(releaseName);
  assertSafeBuildId(buildId);
  // See UNCONFIGURED_IMAGE_REGISTRY — adapter.ts's own "not configured yet" literal, which
  // deploy replaces via `--set`; exempted by identity so the guard stays strict otherwise.
  if (imageRegistry !== UNCONFIGURED_IMAGE_REGISTRY) assertSafeImageRegistry(imageRegistry);
  if (imageDigest !== undefined) assertSafeImageDigest(imageDigest);
  if (providerName !== undefined) assertSafeTelemetryProviderName(providerName);
  assertSafeNodeArchitecture(nodeArchitecture);
  if (transport !== "tls" && transport !== "h2c") {
    throw new Error(
      `Invalid routingService transport ${JSON.stringify(transport)}: expected "tls" or "h2c".`,
    );
  }
  if (failOpen !== undefined && typeof failOpen !== "boolean") {
    throw new Error(
      `Invalid routingService failOpen ${JSON.stringify(failOpen)}: expected a boolean.`,
    );
  }
  const routingNames = routingServiceResourceNames(releaseName);

  const safeBuildId = sanitizeK8sName(buildId);
  const cpuReq = resources?.cpu ?? DEFAULT_ROUTING_RESOURCES.cpu;
  const memReq = resources?.memory ?? DEFAULT_ROUTING_RESOURCES.memory;
  // Default the limits to the requests (see DEFAULT_ROUTING_RESOURCES): an operator who
  // overrides only `cpu` still gets a spec whose meaning does not change with the cluster's
  // bursting support.
  const cpuLim = resources?.cpuLimit ?? cpuReq;
  const memLim = resources?.memoryLimit ?? memReq;
  // N60 (SECURITY). These four are interpolated UNQUOTED below, so they needed no
  // quote-escaping to break out at all: `cpu: "250m\n              INJECTED: yes"`
  // injected a sibling key into the container's `resources` on the first try, and the
  // values.yaml sink next door reached `hostNetwork: true` on the pod. Nothing validated
  // them — not validateConfig, not this template.
  assertSafeQuantity(cpuReq, "routingService.resources.cpu");
  assertSafeQuantity(memReq, "routingService.resources.memory");
  assertSafeQuantity(cpuLim, "routingService.resources.cpuLimit");
  assertSafeQuantity(memLim, "routingService.resources.memoryLimit");
  if (
    requestTimeoutMs !== undefined &&
    (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 0)
  ) {
    throw new Error(
      `Invalid routingService.requestTimeoutMs ${JSON.stringify(requestTimeoutMs)}: expected ` +
        `a non-negative integer number of milliseconds (it is interpolated into a pod env value).`,
    );
  }

  // S7: same values seam as the pool Deployment — the digest is only knowable after push.
  const imageRef =
    imageDigest !== undefined
      ? `${imageRegistry}/routing-service@${imageDigest}`
      : `${imageRegistry}/routing-service{{ with .Values.routingService.image.digest }}@{{ . }}{{ else }}:${buildId}{{ end }}`;
  const imagePullPolicy =
    imageDigest !== undefined
      ? "IfNotPresent"
      : `{{ with .Values.routingService.image.digest }}IfNotPresent{{ else }}Always{{ end }}`;

  // N87: build-scoped secret name (see internal-secret.ts). The routing tier is a single
  // in-place Deployment, so this moves with the image on every deploy — and rollback patches
  // it back alongside NEXT_BUILD_ID, or the reverted edge would present the rolled-away-from
  // build's secret to the rolled-back pools.
  const internalSecretEnv = renderInternalSecretEnv(releaseName, buildId, "            ");
  // Same env blocks as the pool template (see renderUserEnvBlocks): NODE-runtime middleware
  // executes in THIS container and reads process.env at request time.
  const { userEnv, userEnvFrom } = renderUserEnvBlocks(env, envFrom, {
    hasDeploymentId: Boolean(deploymentId),
  });
  const deploymentIdEnv = deploymentId
    ? `\n            - name: NEXT_DEPLOYMENT_ID\n              value: ${escapeHelmActions(JSON.stringify(deploymentId))}`
    : "";
  const providerNameEnv = providerName
    ? `\n            - name: ADAPTER_K8S_PROVIDER_NAME\n              value: ${JSON.stringify(providerName)}`
    : "";
  const tlsIdentityEnv =
    transport === "tls"
      ? `\n            - name: TLS_CERT_FILE\n              value: /tmp/tls/tls-cert.pem\n            - name: TLS_KEY_FILE\n              value: /tmp/tls/tls-key.pem`
      : "";
  // Registry pull auth (config imagePullSecrets) — "" when unconfigured (byte-identical
  // charts for public registries). Same baked pattern as renderDeployment.
  const pullSecretsBlock = renderImagePullSecrets(pullSecrets, "      ");
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${routingNames.deployment}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: routing-service
spec:
  # Zero-downtime rollout behind a standalone NEG. The routing service is the ext_proc
  # backend; when it rolls to a new build image, old pods must not drain from the NEG
  # before new pods are health-checked into it by the GCP load balancer — otherwise the
  # fail-closed callout 500s for the sync window (observed ~90s on a redeploy). Never drop
  # below desired replicas, and count a new pod as "available" only after it has been Ready
  # long enough for the LB backend health check to pass.
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0
      maxSurge: 1
  # A2: shared with the pool template, and the cutover's derived rollout wait (gates.ts
  # deriveRolloutWaitBudget) is derived from it — plus terminationGracePeriodSeconds below —
  # per replica. This is the one Deployment helm patches IN PLACE on every build, so it is the
  # only one that actually pays the serial preStop cost, and D2 (waitRoutingRollout) is the
  # only consumer of that derivation. A2-repair: D2 reads THIS Deployment's own spec.replicas
  # to feed it. It shipped fed from max(previousReplicasByPool), i.e. the POOL tier's count —
  # this tier is scaled by its own HPA (routing-service-hpa.ts, min 2 / max 10 by default) and
  # the two numbers are unrelated.
  minReadySeconds: ${MIN_READY_SECONDS}
  selector:
    matchLabels:
      app.kubernetes.io/name: "${releaseName}"
      app.kubernetes.io/component: routing-service
  template:
    metadata:
      labels:
        app.kubernetes.io/name: "${releaseName}"
        app.kubernetes.io/component: routing-service
        app.kubernetes.io/version: "${safeBuildId}"
    spec:
      # The routing service never calls the Kubernetes API — don't mount a SA token.
      automountServiceAccountToken: false
${pullSecretsBlock}      nodeSelector:
        kubernetes.io/arch: "${nodeArchitecture}"
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      # Withdraw readiness at the START of preStop, then keep serving while the LB
      # removes this endpoint. The hook also works with retained older images: their
      # health server returns 404 for /drain, leaving the original sleep in effect.
      terminationGracePeriodSeconds: ${TERMINATION_GRACE_SECONDS}
      # N65. The tier defaults to 2 replicas that the scheduler is free to co-locate, and
      # the callout is fail-CLOSED whenever the app has middleware — losing both replicas
      # is a total 500, not degraded service. Soft (ScheduleAnyway) so a small cluster
      # never fails to schedule the second replica.
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: "${releaseName}"
              app.kubernetes.io/component: routing-service
      containers:
        - name: routing-service
          image: "${imageRef}"
          imagePullPolicy: ${imagePullPolicy}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          lifecycle:
            preStop:
              exec:
                command:
                  - node
                  - -e
                  - >-
                    const start = Date.now();
                    fetch('http://127.0.0.1:8081/drain', {method: 'POST', signal: AbortSignal.timeout(2000)})
                    .catch(error => console.error('Readiness withdrawal failed:', error.message))
                    .finally(() => setTimeout(() => {}, Math.max(0, ${PRESTOP_DRAIN_SECONDS * 1000} - (Date.now() - start))));
          ports:
            - containerPort: 8443
              name: grpc
            - containerPort: 8081
              name: health
          env:
            - name: NODE_ENV
              value: production
            - name: ADAPTER_K8S_INITIAL_BUILD_MISMATCH
              value: "{{ if eq .Values.cutover.mode "job" }}{{ ne .Values.previousBuildId "${safeBuildId}" }}{{ else }}{{ ne .Values.activeBuildId "${safeBuildId}" }}{{ end }}"
            - name: NEXT_BUILD_ID
              value: "${buildId}"
            - name: PORT
              value: "8443"
            - name: HEALTH_PORT
              value: "8081"
            - name: ROUTING_TRANSPORT
              value: "${transport}"${tlsIdentityEnv}
            - name: ROUTING_FAIL_OPEN
              value: "${failOpen === false ? "false" : "true"}"
            - name: ROUTING_DRAIN_DELAY_MS
              value: "${PRESTOP_DRAIN_SECONDS * 1000}"
            - name: ROUTING_REQUEST_TIMEOUT_MS
              value: "${requestTimeoutMs ?? 4000}"
            - name: CONFIG_DIR
              value: /config
            # Pin BAKED_CONFIG_DIR explicitly in pod env (not only Dockerfile ENV) so user
            # envFrom ConfigMaps/Secrets cannot override it and weaken S1 manifest verification.
            - name: BAKED_CONFIG_DIR
              value: /app/config
            # The per-replica TLS cert generated at container start needs the release
            # name + namespace to build its CN/SAN (cert lands in /tmp/tls).
            - name: RELEASE_NAME
              value: "${releaseName}"
            - name: NAMESPACE
              valueFrom:
                fieldRef:
                  fieldPath: metadata.namespace
${retention ? retentionEnv : ""}${internalSecretEnv}${deploymentIdEnv}${providerNameEnv}${userEnv}${userEnvFrom}
          volumeMounts:
            - name: committed-build
              mountPath: /committed
              readOnly: true
${retention ? retentionMount : ""}            - name: routing-manifest
              mountPath: /config
              readOnly: true
            # readOnlyRootFilesystem makes / read-only; the runtime TLS cert
            # generation writes under /tmp/tls, backed by this emptyDir. NOT in-memory
            # (that needs \`medium: Memory\`) — node disk, bounded by the sizeLimit below.
            - name: tmp
              mountPath: /tmp
          # httpGet, not a socket check: a wedged event loop still accepts a TCP
          # connection but fails to *serve* /healthz, so a broken-but-listening pod
          # gets evicted from the NEG instead of silently failing callouts.
          startupProbe:
            httpGet:
              path: /readyz
              port: 8081
            periodSeconds: ${STARTUP_PROBE_PERIOD_SECONDS}
            timeoutSeconds: 3
            failureThreshold: ${STARTUP_PROBE_FAILURE_THRESHOLD}
          readinessProbe:
            httpGet:
              path: /readyz
              port: 8081
            initialDelaySeconds: 3
            periodSeconds: ${READINESS_PROBE_PERIOD_SECONDS}
            timeoutSeconds: 3
            failureThreshold: ${READINESS_PROBE_FAILURE_THRESHOLD}
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8081
            initialDelaySeconds: 10
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 3
          resources:
            requests:
              cpu: "${cpuReq}"
              memory: "${memReq}"
              ephemeral-storage: "64Mi"
            limits:
              cpu: "${cpuLim}"
              memory: "${memLim}"
              ephemeral-storage: "128Mi"
      volumes:
        - name: committed-build
          configMap:
            name: ${releaseName}-adapter-state
            optional: true
            items:
              - key: committed-build
                path: build-id
${retention ? retentionVolume(releaseName) : ""}        - name: routing-manifest
          configMap:
            # PER-BUILD, deliberately (2026-07-30): mounting the stable mutable CM raced
            # kubelet's ConfigMap-update propagation on every deploy — a new pod could mount
            # the pre-upgrade manifest and the match guard crashed it. A per-build name is a
            # fresh GET with no propagation window. Rollback re-points to the previous
            # build's snapshot, which its retained render names automatically.
            name: ${routingManifestSnapshotNameFor(releaseName, buildId)}
        - name: tmp
          emptyDir:
            sizeLimit: 64Mi
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: ${routingNames.pdb}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: routing-service
spec:
  # N65. A single node drain could otherwise evict every routing-service replica through
  # the eviction API at once. With middleware present the callout is fail-closed, so that
  # is a total 500 for the release — the one tier where "degraded" is not an option.
  minAvailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      app.kubernetes.io/name: "${releaseName}"
      app.kubernetes.io/component: routing-service
`;
}
