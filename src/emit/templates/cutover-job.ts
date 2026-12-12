// src/emit/templates/cutover-job.ts
//
// GitOps PR2 (design §4.2 + real-cluster gap #4): the in-cluster cutover Job's chart
// templates, rendered by `adapter-k8s emit --cutover job` INTO THE BUNDLE CHART, each
// gated on `{{- if eq .Values.cutover.mode "job" }}` so a bundle flipped back to
// `mode: none` renders none of them.
//
// The Job is a PLAIN, per-build-named batch/v1 Job — Flux-native by construction (gap #4:
// the population is 94/6 Flux/Argo, and Flux has no sync-hook machinery, so correctness
// cannot depend on one). It is applied WITH the bundle like any other resource and runs
// once when the sync creates it; per-build naming (same digest-suffix idiom as
// routeExtJobName) means a no-op re-sync of the same bundle does NOT re-run a completed
// cutover — Kubernetes Jobs are immutable, so the completed object just sits there. Argo
// PostSync hook annotations are OPTIONAL sugar for the PR3 recipes, never required for
// correctness, and are deliberately absent here.
import { createHash } from "node:crypto";
import type { RoutingReadiness } from "../../composition-plan/index.js";
import { legacyInternalSecretName } from "./internal-secret.js";
import {
  assertSafeBuildId,
  assertSafeNamespace,
  assertSafeReleaseName,
  assertSafeSecretName,
  assertSafeServiceName,
  escapeHelmActions,
  keepAtBirthAnnotationEntries,
  renderImagePullSecrets,
  sanitizeK8sName,
} from "./utils.js";

interface CutoverRbacRule {
  apiGroup: string;
  resource: string;
  verbs: Set<string>;
}

export interface CutoverRbacOptions {
  releaseName: string;
  /** Namespace containing both the Role and every readiness object it may observe. */
  namespace: string;
  readiness?: readonly RoutingReadiness[];
  hasEnvoyExtensionPolicy?: boolean;
  hasHealthCheckPolicy?: boolean;
  /**
   * Exact release-owned dispatch Secret names the Job may read (`get` only, `resourceNames`-bound)
   * for edge revert and retention verification. Eliminates namespace-wide Secret disclosure.
   * Defaults to the legacy release-scoped dispatch Secret name when omitted.
   */
  knownSecretNames?: readonly string[];
  /**
   * Exact stable Service names the Job may `patch` during selector cutover/revert. When provided,
   * `services` `patch` is split into a `resourceNames`-scoped rule so unrelated namespace Services
   * cannot be repointed.
   */
  stableServiceNames?: readonly string[];
  /**
   * Enable `pods/exec` ONLY when previous-build retention verification or explicit diagnostic exec
   * is required. Off by default to avoid granting container exec across namespace pods.
   */
  hasRetention?: boolean;
  /** Explicit opt-in for legacy namespace-wide dispatch-Secret GC (`list`/`delete` on secrets). */
  allowNamespaceWideSecretGc?: boolean;
}

const BASE_RBAC_KEYS = new Set([
  "/services",
  "apps/deployments",
  "apps/replicasets",
  "apps/deployments/scale",
  "autoscaling/horizontalpodautoscalers",
  "/pods",
  "/pods/exec",
  "/pods/log",
  "batch/jobs",
  "/configmaps",
  "/secrets",
  "policy/poddisruptionbudgets",
]);

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function apiGroup(apiVersion: string): string {
  const separator = apiVersion.indexOf("/");
  return separator === -1 ? "" : apiVersion.slice(0, separator);
}

function readinessAccess(
  namespace: string,
  readiness: readonly RoutingReadiness[],
): CutoverRbacRule[] {
  const rules = new Map<string, CutoverRbacRule>();
  const add = (group: string, resource: string, verb: "get" | "list") => {
    const key = `${group}/${resource}`;
    if (BASE_RBAC_KEYS.has(key)) return;
    const rule = rules.get(key) ?? { apiGroup: group, resource, verbs: new Set<string>() };
    rule.verbs.add(verb);
    rules.set(key, rule);
  };
  const requireLocal = (objectNamespace: string | undefined, label: string) => {
    if (objectNamespace === undefined) {
      throw new Error(
        `Cutover Job readiness ${label} has no namespace. A namespace-scoped Role cannot ` +
          `safely infer whether that resource is namespaced or cluster-scoped.`,
      );
    }
    if (objectNamespace !== namespace) {
      throw new Error(
        `Cutover Job readiness ${label} is in namespace ${JSON.stringify(objectNamespace)}, ` +
          `outside the Job namespace ${JSON.stringify(namespace)}. Cross-namespace readiness ` +
          `requires an explicit external gate; emit will not widen the Job to a ClusterRole.`,
      );
    }
  };

  for (const check of readiness) {
    switch (check.kind) {
      case "gcp-traffic-extension":
        break;
      case "kubernetes-service-endpoints":
        requireLocal(check.service.namespace, `for Service ${check.service.name}`);
        add("discovery.k8s.io", "endpointslices", "list");
        break;
      case "kubernetes-condition":
      case "kubernetes-job-complete":
      case "kubernetes-deployment-available":
        requireLocal(check.object.namespace, `for ${check.object.resource}/${check.object.name}`);
        add(apiGroup(check.object.apiVersion), check.object.resource, "get");
        break;
    }
  }
  return [...rules.values()].sort((a, b) =>
    compareStrings(`${a.apiGroup}/${a.resource}`, `${b.apiGroup}/${b.resource}`),
  );
}

function renderAdditionalRbacRules(options: CutoverRbacOptions): string {
  const rules = new Map<string, CutoverRbacRule>();
  const merge = (rule: CutoverRbacRule) => {
    const key = `${rule.apiGroup}/${rule.resource}`;
    const existing = rules.get(key) ?? {
      apiGroup: rule.apiGroup,
      resource: rule.resource,
      verbs: new Set<string>(),
    };
    for (const verb of rule.verbs) existing.verbs.add(verb);
    rules.set(key, existing);
  };
  for (const rule of readinessAccess(options.namespace, options.readiness ?? [])) merge(rule);
  if (options.hasEnvoyExtensionPolicy) {
    merge({
      apiGroup: "gateway.envoyproxy.io",
      resource: "envoyextensionpolicies",
      verbs: new Set(["get"]),
    });
  }
  if (options.hasHealthCheckPolicy) {
    merge({
      apiGroup: "networking.gke.io",
      resource: "gcpbackendpolicies",
      verbs: new Set(["get", "list", "delete"]),
    });
    merge({
      apiGroup: "networking.gke.io",
      resource: "healthcheckpolicies",
      verbs: new Set(["get", "list", "delete"]),
    });
  }
  const order = ["get", "list", "watch", "create", "update", "patch", "delete"];
  return [...rules.values()]
    .sort((a, b) => compareStrings(`${a.apiGroup}/${a.resource}`, `${b.apiGroup}/${b.resource}`))
    .map(
      (rule) => `  - apiGroups: ${JSON.stringify([rule.apiGroup])}
    resources: ${JSON.stringify([rule.resource])}
    verbs: ${JSON.stringify([...rule.verbs].sort((a, b) => order.indexOf(a) - order.indexOf(b)))}`,
    )
    .join("\n");
}

/** Component label on the Job (and the pane the operator greps for). */
export const CUTOVER_JOB_COMPONENT = "cutover-job";

/** Component label on the per-build emit-metadata ConfigMap — the GC sweep keys on it. */
export const EMIT_METADATA_COMPONENT = "emit-metadata";

/**
 * Per-build cutover Job name: `<release>-cutover-<12 hex>` — the same 48-bit digest
 * suffix idiom as routeExtJobName, for the same two reasons: Jobs are immutable (each
 * build needs a fresh name) and the digest survives any truncation, so two build ids can
 * never collide on one Job name (a collision would make the second build's promotion a
 * silent no-op — the completed first Job "is" the cutover).
 */
const CUTOVER_JOB_FORCE_SUFFIX_LEN = "-force".length; // 6 chars reserved inside 63-char limit

export function cutoverJobName(releaseName: string, buildId: string): string {
  assertSafeReleaseName(releaseName);
  assertSafeBuildId(buildId);
  const buildDigest = createHash("sha256").update(buildId).digest("hex").slice(0, 12);
  const suffix = `-cutover-${buildDigest}`;
  // Always reserve 6 chars for the conditional `-force` suffix (`cutover.forcePromotion: true`)
  // inside Kubernetes' 63-char DNS-1123 name cap: a 40-char releaseName + `-cutover-` + 12 hex
  // is 61 chars, which would become an invalid 67-char Job name when `-force` is appended.
  const maxPrefixLen = 63 - CUTOVER_JOB_FORCE_SUFFIX_LEN - suffix.length; // 36 chars
  if (releaseName.length <= maxPrefixLen) {
    return `${releaseName}${suffix}`;
  }
  // When releaseName exceeds 36 chars, embed a 6-hex digest of the full releaseName so two
  // releases in the same namespace sharing a 36-char prefix never collide on one Job name.
  const releaseDigest = createHash("sha256").update(releaseName).digest("hex").slice(0, 6);
  const prefix = releaseName.slice(0, maxPrefixLen - 7).replace(/-+$/, "");
  return `${prefix}-${releaseDigest}${suffix}`;
}

/** Stable ServiceAccount/Role/RoleBinding names — replaced in place by every sync. */
export function cutoverServiceAccountName(releaseName: string): string {
  return sanitizeK8sName(`${releaseName}-cutover-sa`);
}
export function cutoverRoleName(releaseName: string): string {
  return sanitizeK8sName(`${releaseName}-cutover`);
}

/**
 * Per-build emit-metadata ConfigMap name. Per-build (not stable) for the same reason the
 * routing-manifest snapshot CM is: kubelet propagates UPDATES to watched ConfigMaps
 * asynchronously (minutes, degraded clusters — five consecutive deploys died on this,
 * 2026-07-30), while a never-seen NAME is a fresh GET with no propagation window. The
 * Job of bundle N mounts the CM of bundle N atomically from the same manifest.
 */
export function emitMetadataConfigMapName(releaseName: string, buildId: string): string {
  const digest = createHash("sha256").update(buildId).digest("hex").slice(0, 8);
  return sanitizeK8sName(`${releaseName}-emit-meta-${buildId}`, `-${digest}`);
}

/** Path the Job's entrypoint reads the mounted emit-metadata.json from. */
export const EMIT_METADATA_MOUNT_DIR = "/etc/adapter-k8s";
export const EMIT_METADATA_MOUNT_PATH = `${EMIT_METADATA_MOUNT_DIR}/emit-metadata.json`;

export function renderCutoverJob({
  releaseName,
  buildId,
  pullSecrets,
}: {
  releaseName: string;
  buildId: string;
  /** config `imagePullSecrets` — the Job pod pulls the cutover image too (gap #2). */
  pullSecrets?: string[];
}): string {
  assertSafeReleaseName(releaseName);
  assertSafeBuildId(buildId);
  const pullSecretsBlock = renderImagePullSecrets(pullSecrets, "      ");
  return `{{- if eq .Values.cutover.mode "job" }}
# The in-cluster cutover Job (design §4.2, PLAIN by design — real-cluster gap #4):
# applied with the bundle like any other resource, no Argo hook/sync-wave semantics
# required for correctness. It runs the same gate battery as imperative deploy (exact-
# version rollout waits, route-ext Job completion, generation-guarded policy Accepted,
# HPA warm-up, per-pool /readyz capacity), then patches the stable Service selectors to
# this build, commits the state ConfigMap (cluster-only mode), invalidates CDN, and
# parks the previous build — exiting nonzero (after restoring the edge) on any gate
# failure, which the reconciler surfaces as a failed Job.
apiVersion: batch/v1
kind: Job
metadata:
  name: ${cutoverJobName(releaseName, buildId)}{{ if .Values.cutover.forcePromotion }}-force{{ end }}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
  annotations:
    # The name carries only a digest of the build id — record the full id for operators
    # (an annotation, not a label: build ids may exceed the 63-char label-value cap).
    adapter-k8s.dev/build-id: ${escapeHelmActions(JSON.stringify(buildId))}
spec:
  # One retry absorbs a transient pod-level failure (node drain, image pull blip); a
  # PERSISTENTLY failing build is handled by the poison pill in the entrypoint (the Job
  # records the failed build id in the state ConfigMap and refuses re-promotion without
  # cutover.forcePromotion), so retries can never flap the HPA warm-up indefinitely.
  backoffLimit: 1
  # NO ttlSecondsAfterFinished: the per-build name is the idempotency key — a re-sync of
  # the same bundle must find the completed Job, not a swept one it would re-create.
  template:
    metadata:
      # The same name/component pair as the Job object, so \`kubectl logs -l
      # app.kubernetes.io/component=${CUTOVER_JOB_COMPONENT}\` reaches the PODS (the batch
      # controller only stamps its own job-name labels). Deliberately NOT matched by any
      # NetworkPolicy podSelector (those pair the name label with routing-service/pool
      # components), so the pod's apiserver egress stays unrestricted.
      labels:
        app.kubernetes.io/name: "${releaseName}"
        app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
    spec:
      serviceAccountName: ${cutoverServiceAccountName(releaseName)}
      automountServiceAccountToken: true
      restartPolicy: Never
${pullSecretsBlock}      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: cutover
          image: {{ .Values.cutover.image | quote }}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          env:
            - name: RELEASE_NAME
              value: "${releaseName}"
            # The Job promotes in its own namespace — downward API, never a values echo
            # that could disagree with where the bundle was actually applied.
            - name: NAMESPACE
              valueFrom:
                fieldRef:
                  fieldPath: metadata.namespace
            - name: EMIT_METADATA_PATH
              value: ${EMIT_METADATA_MOUNT_PATH}
            # Poison-pill override (design §8 risk 4): re-promote a build this release's
            # state ConfigMap records as a FAILED promotion. Off by default.
            - name: FORCE_PROMOTION
              value: {{ .Values.cutover.forcePromotion | quote }}
          volumeMounts:
            - name: emit-metadata
              mountPath: ${EMIT_METADATA_MOUNT_DIR}
              readOnly: true
            - name: tmp
              mountPath: /tmp
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              cpu: 500m
              memory: 256Mi
      volumes:
        - name: emit-metadata
          configMap:
            name: ${emitMetadataConfigMapName(releaseName, buildId)}
        - name: tmp
          emptyDir:
            sizeLimit: 64Mi
{{- end }}
`;
}

/**
 * The Job's namespace-scoped RBAC: ServiceAccount + Role + RoleBinding, verbs enumerated
 * from what the cutover module actually executes (each rule names its consumer). No
 * cluster-scoped permissions. The bundle records whether it owns GKE HealthCheckPolicies,
 * and cleanup uses the namespaced API directly.
 */
export function renderCutoverRbac(options: CutoverRbacOptions): string {
  const {
    releaseName,
    namespace,
    knownSecretNames,
    stableServiceNames,
    hasRetention = false,
    allowNamespaceWideSecretGc = false,
  } = options;
  assertSafeReleaseName(releaseName);
  assertSafeNamespace(namespace);
  const sa = cutoverServiceAccountName(releaseName);
  const role = cutoverRoleName(releaseName);
  const additionalRules = renderAdditionalRbacRules(options);

  const normalizedSecretNames = [
    ...new Set(
      knownSecretNames && knownSecretNames.length > 0
        ? knownSecretNames
        : [legacyInternalSecretName(releaseName)],
    ),
  ].sort(compareStrings);
  for (const name of normalizedSecretNames) assertSafeSecretName(name);

  const normalizedServiceNames = stableServiceNames
    ? [...new Set(stableServiceNames)].sort(compareStrings)
    : undefined;
  if (normalizedServiceNames) {
    for (const name of normalizedServiceNames) assertSafeServiceName(name);
  }

  // CWE-266: bind `services` `patch` strictly to the release's known stable Services when known,
  // so a reused SA token cannot repoint unrelated Services in the namespace.
  const serviceRules =
    normalizedServiceNames && normalizedServiceNames.length > 0
      ? `  # E1 selector cutover + revert: patch ONLY this release's stable Services by exact name.
  - apiGroups: [""]
    resources: ["services"]
    resourceNames: ${JSON.stringify(normalizedServiceNames)}
    verbs: ["patch"]
  # E1/E6 read and superseded versioned-Service cleanup.
  - apiGroups: [""]
    resources: ["services"]
    verbs: ["get", "list", "delete"]`
      : `  # E1 selector cutover + revert: read the exact live selectors, patch them by NAME.
  # E6 deletes superseded builds' versioned Services.
  - apiGroups: [""]
    resources: ["services"]
    verbs: ["get", "list", "patch", "delete"]`;

  // CWE-266: omit `pods/exec` by default (only retention index verification requires it;
  // failure-path diagnostics fall back gracefully to `pods/log`).
  const podExecRule = hasRetention
    ? `  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["create"]\n`
    : "";

  // CWE-266: constrain Secret reads strictly to this release's known dispatch Secret names via
  // `resourceNames` instead of granting namespace-wide Secret `get`/`list`/`delete`.
  const secretRule = allowNamespaceWideSecretGc
    ? `  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["get", "list", "delete"]`
    : `  - apiGroups: [""]
    resources: ["secrets"]
    resourceNames: ${JSON.stringify(normalizedSecretNames)}
    verbs: ["get"]`;

  return `{{- if eq .Values.cutover.mode "job" }}
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${sa}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
  {{- if and .Values.cutover .Values.cutover.serviceAccount .Values.cutover.serviceAccount.annotations }}
  annotations:
    {{- toYaml .Values.cutover.serviceAccount.annotations | nindent 4 }}
  {{- end }}
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: ${role}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
rules:
${serviceRules}
  # D1/D2 rollout waits (get/list/watch), N64 live replica read (get), edge revert
  # patches the routing Deployment (patch), E6 deletes superseded builds' Deployments.
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch", "patch", "delete"]
  # Recovery authenticates image/Secret pairs against Deployment-owned revision history.
  - apiGroups: ["apps"]
    resources: ["replicasets"]
    verbs: ["list"]
  # kubectl scale (D6 pre-cutover capacity match, E5 park-at-zero) hits the scale
  # subresource.
  - apiGroups: ["apps"]
    resources: ["deployments/scale"]
    verbs: ["patch", "update"]
  # D6 warm-up lifts/restores HPA bounds (patch); E5 deletes the outgoing HPA; the
  # revert path recreates one (create).
  - apiGroups: ["autoscaling"]
    resources: ["horizontalpodautoscalers"]
    verbs: ["get", "list", "create", "patch", "delete"]
  # D7 readiness gate lists pods by label and reads their Ready condition; logs stay read-only.
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ${JSON.stringify(options.hasHealthCheckPolicy ? ["get", "list", "patch"] : ["get", "list"])}
${podExecRule}  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
  # D3 waits on the route-ext registration Job; E6 GCs superseded route-ext Jobs.
  - apiGroups: ["batch"]
    resources: ["jobs"]
    verbs: ["get", "list", "watch", "delete"]
  # The state ConfigMap (N20/N21/N23/S19: read + create/replace under resourceVersion
  # precondition), routing-manifest snapshot retention (get/create/patch via apply +
  # annotate/label), and E6's snapshot/plan CM pruning (delete).
  - apiGroups: [""]
    resources: ["configmaps"]
    verbs: ["get", "list", "create", "update", "patch", "delete"]
  # Edge revert and retention probe ONLY this release's known dispatch Secret(s) by exact name.
${secretRule}
  # E6's retained stable-resource sweep lists PodDisruptionBudgets by label, reads each
  # to confirm it selects the pool it claims to, and deletes the obsolete ones. Without
  # this rule the sweep is forbidden — non-fatal (it runs after the state commit and is
  # best-effort), but every Job logs the failure and removed pools' PDBs are never GC'd.
  - apiGroups: ["policy"]
    resources: ["poddisruptionbudgets"]
    verbs: ["get", "list", "delete"]
  # Read-only composition readiness and optional controller cleanup permissions are
  # projected from this bundle's plan/capabilities. No unrelated CRD receives access.
${additionalRules}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ${role}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${CUTOVER_JOB_COMPONENT}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ${role}
subjects:
  - kind: ServiceAccount
    name: ${sa}
{{- end }}
`;
}

/**
 * The per-build emit-metadata ConfigMap the Job mounts (§4.2: "emit-metadata.json,
 * mounted via the bundle's per-build ConfigMap — it is small and non-secret"). Written
 * by emit with the SAME JSON it writes to the bundle root, minus nothing the Job needs.
 */
export function renderEmitMetadataConfigMap({
  releaseName,
  buildId,
  emitMetadataJson,
}: {
  releaseName: string;
  buildId: string;
  emitMetadataJson: string;
}): string {
  assertSafeReleaseName(releaseName);
  assertSafeBuildId(buildId);
  const indented = escapeHelmActions(emitMetadataJson)
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  return `{{- if eq .Values.cutover.mode "job" }}
apiVersion: v1
kind: ConfigMap
metadata:
  name: ${emitMetadataConfigMapName(releaseName, buildId)}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: ${EMIT_METADATA_COMPONENT}
    app.kubernetes.io/version: "${sanitizeK8sName(buildId)}"
  annotations:
${keepAtBirthAnnotationEntries("    ")}data:
  emit-metadata.json: |-
${indented}
{{- end }}
`;
}
