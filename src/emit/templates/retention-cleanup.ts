import { createHash } from "node:crypto";
import {
  assertSafeBuildId,
  assertSafeKubernetesObjectName,
  assertSafePoolName,
  assertSafeReleaseName,
  renderImagePullSecrets,
} from "./utils.js";
import { DIGEST_RE } from "../../pipeline/digests.js";
import type { TargetArchitecture } from "../../target-platform.js";

/** Stable ServiceAccount/Role/CronJob name for expired retention cleanup. */
export function retentionCleanupServiceAccountName(releaseName: string): string {
  assertSafeReleaseName(releaseName);
  return `${releaseName.slice(0, 24)}-retire-${createHash("sha256").update(releaseName).digest("hex").slice(0, 8)}`;
}

export function renderRetentionCleanup(options: {
  releaseName: string;
  buildId: string;
  poolName: string;
  imageDigest?: string;
  nodeArchitecture: TargetArchitecture;
  pullSecrets?: string[];
  /**
   * Optional static list of exact retained Deployment names permitted for `deployments/scale`
   * `patch`. When omitted, the template binds `resourceNames` dynamically from
   * `.Values.retention.scaleTargets` (emitting NO `deployments/scale` rule when empty).
   */
  scaleTargets?: string[];
}): string {
  const {
    releaseName,
    buildId,
    poolName,
    imageDigest,
    nodeArchitecture,
    pullSecrets = [],
    scaleTargets,
  } = options;
  assertSafeReleaseName(releaseName);
  assertSafeBuildId(buildId);
  assertSafePoolName(poolName);
  if (imageDigest !== undefined && !DIGEST_RE.test(imageDigest))
    throw new Error("Invalid cleanup image digest");
  if (nodeArchitecture !== "amd64" && nodeArchitecture !== "arm64")
    throw new Error("Invalid cleanup architecture");
  if (scaleTargets !== undefined) {
    for (const target of scaleTargets) {
      assertSafeKubernetesObjectName(target, "retention scale target");
    }
  }
  const name = retentionCleanupServiceAccountName(releaseName);
  const pool = `(index .Values.pools "${poolName}")`;
  const image =
    `{{ .Values.global.image.registry }}/{{ ${pool}.image.repository }}` +
    (imageDigest
      ? `@${imageDigest}`
      : `{{ with ${pool}.image.digest }}@{{ . }}{{ else }}:${buildId}{{ end }}`);
  const metadata = `  name: ${name}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: retention-cleanup`;
  // CWE-266: never grant namespace-wide `deployments/scale` without `resourceNames`.
  // Constrain `patch` strictly to the exact retained previous-build Deployment names
  // (populated at deploy/emit time via `.Values.retention.scaleTargets`, or omitted completely
  // when no retained build exists).
  const scaleRule =
    scaleTargets !== undefined
      ? scaleTargets.length > 0
        ? `  - apiGroups: ["apps"]
    resources: ["deployments/scale"]
    resourceNames:
${scaleTargets.map((t) => `      - "${t}"`).join("\n")}
    verbs: ["patch"]\n`
        : ""
      : `{{- if and .Values.retention .Values.retention.scaleTargets }}
  - apiGroups: ["apps"]
    resources: ["deployments/scale"]
    resourceNames:
    {{- range .Values.retention.scaleTargets }}
      - {{ . | quote }}
    {{- end }}
    verbs: ["patch"]
{{- end }}\n`;
  return `apiVersion: v1
kind: ServiceAccount
metadata:
${metadata}
automountServiceAccountToken: false
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
${metadata}
rules:
  - apiGroups: [""]
    resources: ["configmaps"]
    resourceNames: ["${releaseName}-adapter-state"]
    verbs: ["get"]
  - apiGroups: [""]
    resources: ["services"]
    verbs: ["list"]
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["list"]
${scaleRule}  - apiGroups: ["autoscaling"]
    resources: ["horizontalpodautoscalers"]
    verbs: ["list"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
${metadata}
subjects:
  - kind: ServiceAccount
    name: ${name}
    namespace: {{ .Release.Namespace | quote }}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ${name}
---
apiVersion: batch/v1
kind: CronJob
metadata:
${metadata}
spec:
  schedule: "* * * * *"
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 60
  successfulJobsHistoryLimit: 1
  failedJobsHistoryLimit: 1
  jobTemplate:
    spec:
      backoffLimit: 1
      activeDeadlineSeconds: 90
      ttlSecondsAfterFinished: 300
      template:
        metadata:
          labels:
            app.kubernetes.io/name: "${releaseName}"
            app.kubernetes.io/component: retention-cleanup
        spec:
          serviceAccountName: ${name}
          automountServiceAccountToken: true
          restartPolicy: Never
          nodeSelector:
            kubernetes.io/arch: "${nodeArchitecture}"
${renderImagePullSecrets(pullSecrets, "          ")}          securityContext:
            runAsNonRoot: true
            runAsUser: 1000
            runAsGroup: 1000
            seccompProfile:
              type: RuntimeDefault
          containers:
            - name: retention-cleanup
              image: "${image}"
              imagePullPolicy: ${imageDigest ? "IfNotPresent" : `{{ if ${pool}.image.digest }}IfNotPresent{{ else }}Always{{ end }}`}
              command: ["node", "/app/retention-cleanup.cjs"]
              env:
                - name: RELEASE_NAME
                  value: "${releaseName}"
                - name: NAMESPACE
                  valueFrom:
                    fieldRef:
                      fieldPath: metadata.namespace
              resources:
                requests:
                  cpu: 100m
                  memory: 128Mi
                  ephemeral-storage: 128Mi
                limits:
                  cpu: 100m
                  memory: 128Mi
                  ephemeral-storage: 128Mi
              securityContext:
                allowPrivilegeEscalation: false
                readOnlyRootFilesystem: true
                capabilities:
                  drop: ["ALL"]
`;
}
