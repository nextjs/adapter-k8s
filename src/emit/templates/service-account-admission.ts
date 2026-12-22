// src/emit/templates/service-account-admission.ts
//
// Kubernetes 1.33+ ValidatingAdmissionPolicy + ValidatingAdmissionPolicyBinding reserving the
// adapter's privileged lifecycle ServiceAccounts (`<release>-retire-<hash>` and
// `<release>-cutover-sa`) exclusively for their legitimate Kubernetes controllers and container
// contracts.
//
// Why this exists (CWE-266): namespace-scoped RBAC cannot stop another principal with Pod or Job
// creation in the same namespace from specifying `serviceAccountName: <lifecycle-sa>` and
// harvesting its projected token — and Pod-controlled fields (`ownerReferences`, labels, command)
// can be forged by a Pod creator. This policy enforces **requester identity**
// (`request.userInfo.username`):
// - `pods`: ONLY `system:serviceaccount:kube-system:job-controller` may create/update Pods using
//   either lifecycle ServiceAccount (plus strict container command/args/env/image/mounts/lifecycle
//   contract).
// - `pods/ephemeralcontainers`: ALWAYS denied on Pods selecting either lifecycle ServiceAccount.
// - `batch/v1` `jobs`:
//   - `retention-cleanup` SA: ONLY `system:serviceaccount:kube-system:cronjob-controller` may
//     create/update Jobs selecting this ServiceAccount (plus strict container/mounts/lifecycle
//     contract).
//   - `cutover-sa`: enforces the exact container contract (no command/args override, allowlisted
//     env names only — blocking `NODE_OPTIONS` injection — no lifecycle hooks, exact volumeMounts/
//     volumes only, zero initContainers, digest-pinned image when supplied) AND restricts creator
//     identity to `allowedCutoverJobCreators` when set.
// - `batch/v1` `cronjobs`:
//   - `retention-cleanup` SA: enforces the exact CronJob name, labels, and container/mounts/
//     lifecycle contract so a CronJob creator cannot smuggle arbitrary code or volumeMounts
//     through `kube-system:cronjob-controller`.
//   - `cutover-sa`: ALWAYS denied (cutover runs only as a per-build `batch/v1` Job, never a
//     CronJob).
//
// Opt-in in the Helm chart (`admission.reserveLifecycleServiceAccounts: true`) because
// ValidatingAdmissionPolicy objects are cluster-scoped and namespace-only Helm installs lack
// cluster-admin create permissions.
import { createHash } from "node:crypto";
import {
  assertSafeKubernetesObjectName,
  assertSafeNamespace,
  assertSafeReleaseName,
  escapeHelmActions,
  sanitizeK8sName,
} from "./utils.js";
import { retentionCleanupServiceAccountName } from "./retention-cleanup.js";
import {
  CUTOVER_JOB_COMPONENT,
  EMIT_METADATA_MOUNT_DIR,
  cutoverServiceAccountName,
} from "./cutover-job.js";
import { ROUTE_EXT_JOB_IMAGE } from "./route-ext-update-job.js";

const POD_CONTROLLER_USERNAMES = [
  "system:serviceaccount:kube-system:job-controller",
  // Distributions running kube-controller-manager without --use-service-account-credentials
  // authenticate both job and cronjob controllers as the cluster control-plane identity.
  "system:kube-controller-manager",
] as const;
const JOB_CREATOR_CONTROLLER_USERNAMES = [
  "system:serviceaccount:kube-system:cronjob-controller",
  "system:kube-controller-manager",
] as const;

export interface LifecycleServiceAccountAdmissionOptions {
  releaseName: string;
  namespace: string;
  /** Include the retention-cleanup ServiceAccount reservation rules. */
  reserveRetentionCleanup?: boolean;
  /** Include the GitOps cutover-job ServiceAccount reservation rules. */
  reserveCutoverJob?: boolean;
  /** Include the Workload-Identity deploy-sa (`<release>-deploy-sa`) reservation rules. */
  reserveDeployJob?: boolean;
  /** Optional exact digest-pinned image reference required for the retention-cleanup container. */
  retentionImage?: string;
  /** Optional exact digest-pinned image reference required for the cutover-job container. */
  cutoverImage?: string;
  /**
   * Optional exact per-build emit-metadata ConfigMap name allowed for the cutover Job's
   * `emit-metadata` volume. When omitted, any `<releaseName>-emit-meta-*` ConfigMap is accepted.
   */
  emitMetadataConfigMapName?: string;
  /**
   * Optional static list of Kubernetes usernames authorized to create/update `batch/v1` Jobs
   * selecting `<release>-cutover-sa` (e.g. Argo CD or Flux controller ServiceAccount).
   * In Helm-gated templates, `.Values.admission.allowedCutoverJobCreators` can also supply this.
   */
  allowedCutoverJobCreators?: readonly string[];
  /**
   * Optional static list of Kubernetes usernames authorized to create/update `batch/v1` Jobs
   * selecting `<release>-deploy-sa` (the Workload-Identity traffic-extension registration Job).
   * In Helm-gated templates, `.Values.admission.allowedDeployJobCreators` can also supply this.
   */
  allowedDeployJobCreators?: readonly string[];
  /**
   * Wrap the emitted YAML in a Helm values gate (`admission.reserveLifecycleServiceAccounts`).
   * Keep false for standalone cluster-admin manifests.
   */
  helmGated?: boolean;
}

export function lifecycleAdmissionPolicyName(releaseName: string, namespace: string): string {
  assertSafeReleaseName(releaseName);
  assertSafeNamespace(namespace);
  const digest = createHash("sha256")
    .update(`${namespace}\0${releaseName}`)
    .digest("hex")
    .slice(0, 10);
  return sanitizeK8sName(`${releaseName}-lifecycle-sa`, `-${digest}`);
}

function celStringLiteral(value: string): string {
  return JSON.stringify(value);
}

// Kubernetes' built-in ServiceAccount mutating admission plugin injects a projected
// `kube-api-access-*` token volume onto Pods with `automountServiceAccountToken: true` BEFORE
// ValidatingAdmissionPolicy runs. Allow ONLY that exact read-only projected token mount on Pod
// specs (`allowProjectedServiceAccountVolume = true`), never on Job or CronJob templates.
const KUBE_API_ACCESS_MOUNT_CLAUSE =
  `(m.name.startsWith('kube-api-access-') && ` +
  `m.mountPath == '/var/run/secrets/kubernetes.io/serviceaccount' && ` +
  `has(m.readOnly) && m.readOnly == true)`;
const KUBE_API_ACCESS_VOLUME_CLAUSE = `(v.name.startsWith('kube-api-access-') && has(v.projected))`;

function buildRetentionContainerClauses(
  specPath: string,
  retentionImage?: string,
  allowProjectedServiceAccountVolume = false,
): string[] {
  const c = `${specPath}.containers[0]`;
  const clauses = [
    `(!has(${specPath}.initContainers) || size(${specPath}.initContainers) == 0)`,
    `size(${specPath}.containers) == 1`,
    `${c}.command == ['node', '/app/retention-cleanup.cjs']`,
    `(!has(${c}.args) || size(${c}.args) == 0)`,
    `(!has(${c}.env) || ${c}.env.all(e, e.name in ['RELEASE_NAME', 'NAMESPACE']))`,
    `(!has(${c}.envFrom) || size(${c}.envFrom) == 0)`,
    `!has(${c}.lifecycle)`,
    `!has(${c}.livenessProbe)`,
    `!has(${c}.readinessProbe)`,
    `!has(${c}.startupProbe)`,
    allowProjectedServiceAccountVolume
      ? `(!has(${c}.volumeMounts) || ${c}.volumeMounts.all(m, !has(m.subPath) && !has(m.subPathExpr) && ${KUBE_API_ACCESS_MOUNT_CLAUSE}))`
      : `(!has(${c}.volumeMounts) || size(${c}.volumeMounts) == 0)`,
    allowProjectedServiceAccountVolume
      ? `(!has(${specPath}.volumes) || ${specPath}.volumes.all(v, ${KUBE_API_ACCESS_VOLUME_CLAUSE}))`
      : `(!has(${specPath}.volumes) || size(${specPath}.volumes) == 0)`,
  ];
  if (retentionImage) {
    clauses.push(`${c}.image == ${celStringLiteral(retentionImage)}`);
  }
  return clauses;
}

function buildCutoverContainerClauses(
  specPath: string,
  releaseName: string,
  cutoverImage?: string,
  emitMetadataConfigMapName?: string,
  allowProjectedServiceAccountVolume = false,
): string[] {
  const c = `${specPath}.containers[0]`;
  const allowedMounts = [
    `(m.name == 'emit-metadata' && m.mountPath == ${celStringLiteral(EMIT_METADATA_MOUNT_DIR)} && has(m.readOnly) && m.readOnly == true)`,
    `(m.name == 'tmp' && m.mountPath == '/tmp')`,
    ...(allowProjectedServiceAccountVolume ? [KUBE_API_ACCESS_MOUNT_CLAUSE] : []),
  ];
  const cmNameClause = emitMetadataConfigMapName
    ? `v.configMap.name == ${celStringLiteral(emitMetadataConfigMapName)}`
    : `v.configMap.name.startsWith(${celStringLiteral(`${releaseName}-emit-meta-`)})`;
  const allowedVolumes = [
    `(v.name == 'emit-metadata' && has(v.configMap) && ${cmNameClause})`,
    `(v.name == 'tmp' && has(v.emptyDir))`,
    ...(allowProjectedServiceAccountVolume ? [KUBE_API_ACCESS_VOLUME_CLAUSE] : []),
  ];
  const clauses = [
    `(!has(${specPath}.initContainers) || size(${specPath}.initContainers) == 0)`,
    `size(${specPath}.containers) == 1`,
    `(!has(${c}.command) || size(${c}.command) == 0)`,
    `(!has(${c}.args) || size(${c}.args) == 0)`,
    `(!has(${c}.env) || ${c}.env.all(e, e.name in ['RELEASE_NAME', 'NAMESPACE', 'EMIT_METADATA_PATH', 'FORCE_PROMOTION']))`,
    `(!has(${c}.envFrom) || size(${c}.envFrom) == 0)`,
    `!has(${c}.lifecycle)`,
    `!has(${c}.livenessProbe)`,
    `!has(${c}.readinessProbe)`,
    `!has(${c}.startupProbe)`,
    `(!has(${c}.volumeMounts) || ${c}.volumeMounts.all(m, !has(m.subPath) && !has(m.subPathExpr) && (${allowedMounts.join(" || ")})))`,
    `(!has(${specPath}.volumes) || ${specPath}.volumes.all(v, ${allowedVolumes.join(" || ")}))`,
  ];
  if (cutoverImage) {
    clauses.push(`${c}.image == ${celStringLiteral(cutoverImage)}`);
  }
  return clauses;
}

function buildDeployJobContainerClauses(
  specPath: string,
  releaseName: string,
  allowProjectedServiceAccountVolume = false,
): string[] {
  const c = `${specPath}.containers[0]`;
  const allowedMounts = [
    `(m.name == 'config' && m.mountPath == '/config' && has(m.readOnly) && m.readOnly == true)`,
    `(m.name == 'tmp' && m.mountPath == '/tmp')`,
    ...(allowProjectedServiceAccountVolume ? [KUBE_API_ACCESS_MOUNT_CLAUSE] : []),
  ];
  const allowedVolumes = [
    `(v.name == 'config' && has(v.configMap) && v.configMap.name == ${celStringLiteral(`${releaseName}-route-ext-config`)})`,
    `(v.name == 'tmp' && has(v.emptyDir))`,
    ...(allowProjectedServiceAccountVolume ? [KUBE_API_ACCESS_VOLUME_CLAUSE] : []),
  ];
  return [
    `(!has(${specPath}.initContainers) || size(${specPath}.initContainers) == 0)`,
    `size(${specPath}.containers) == 1`,
    `${c}.name == 'update-ext'`,
    `${c}.image == ${celStringLiteral(ROUTE_EXT_JOB_IMAGE)}`,
    `${c}.command == ['/bin/sh', '-c']`,
    `(!has(${c}.env) || ${c}.env.all(e, e.name in ['CLOUDSDK_CORE_PROJECT', 'CLOUDSDK_CONFIG']))`,
    `(!has(${c}.envFrom) || size(${c}.envFrom) == 0)`,
    `!has(${c}.lifecycle)`,
    `!has(${c}.livenessProbe)`,
    `!has(${c}.readinessProbe)`,
    `!has(${c}.startupProbe)`,
    `(!has(${c}.volumeMounts) || ${c}.volumeMounts.all(m, !has(m.subPath) && !has(m.subPathExpr) && (${allowedMounts.join(" || ")})))`,
    `(!has(${specPath}.volumes) || ${specPath}.volumes.all(v, ${allowedVolumes.join(" || ")}))`,
  ];
}

/**
 * Render a Kubernetes `admissionregistration.k8s.io/v1` ValidatingAdmissionPolicy +
 * ValidatingAdmissionPolicyBinding that binds the adapter's lifecycle ServiceAccounts strictly to
 * their legitimate Kubernetes controllers (`job-controller` for Pods, `cronjob-controller` for
 * retention Jobs, allowlisted deployer identities for cutover Jobs), blocks `ephemeralcontainers`
 * attachment, and pins the container image/command/env contract.
 */
export function renderLifecycleServiceAccountAdmission(
  options: LifecycleServiceAccountAdmissionOptions,
): string {
  const {
    releaseName,
    namespace,
    reserveRetentionCleanup = false,
    reserveCutoverJob = false,
    reserveDeployJob = false,
    retentionImage,
    cutoverImage,
    emitMetadataConfigMapName,
    allowedCutoverJobCreators,
    allowedDeployJobCreators,
    helmGated = false,
  } = options;
  assertSafeReleaseName(releaseName);
  assertSafeNamespace(namespace);
  if (emitMetadataConfigMapName !== undefined) {
    assertSafeKubernetesObjectName(emitMetadataConfigMapName, "emit-metadata ConfigMap");
  }
  if (!reserveRetentionCleanup && !reserveCutoverJob && !reserveDeployJob) {
    return "";
  }

  const policyName = lifecycleAdmissionPolicyName(releaseName, namespace);
  const validations: Array<{ expression: string; message: string; rawExpression?: boolean }> = [];

  const isPodCreateOrUpdate = `request.resource.group == '' && request.resource.resource == 'pods' && (!has(request.subResource) || request.subResource == '')`;
  const isPodEphemeralContainers = `request.resource.group == '' && request.resource.resource == 'pods' && has(request.subResource) && request.subResource == 'ephemeralcontainers'`;
  const isBatchJob = `request.resource.group == 'batch' && request.resource.resource == 'jobs' && (!has(request.subResource) || request.subResource == '')`;
  const isBatchCronJob = `request.resource.group == 'batch' && request.resource.resource == 'cronjobs' && (!has(request.subResource) || request.subResource == '')`;
  const podControllersList = `[${POD_CONTROLLER_USERNAMES.map(celStringLiteral).join(", ")}]`;
  const cronjobControllersList = `[${JOB_CREATOR_CONTROLLER_USERNAMES.map(celStringLiteral).join(", ")}]`;

  if (reserveRetentionCleanup) {
    const sa = retentionCleanupServiceAccountName(releaseName);
    const podClauses = [
      `request.userInfo.username in ${podControllersList}`,
      `has(object.metadata.labels)`,
      `object.metadata.labels['app.kubernetes.io/name'] == ${celStringLiteral(releaseName)}`,
      `object.metadata.labels['app.kubernetes.io/component'] == 'retention-cleanup'`,
      ...buildRetentionContainerClauses("object.spec", retentionImage, true),
    ];
    validations.push({
      expression:
        `!(${isPodCreateOrUpdate}) || object.spec.serviceAccountName != ${celStringLiteral(sa)} || (` +
        podClauses.join(" && ") +
        `)`,
      message: `ServiceAccount ${sa} may only be used by job-controller Pods running release ${releaseName}'s retention-cleanup contract.`,
    });
    validations.push({
      expression: `!(${isPodEphemeralContainers}) || object.spec.serviceAccountName != ${celStringLiteral(sa)}`,
      message: `Ephemeral containers may not be attached to Pods using ServiceAccount ${sa}.`,
    });
    validations.push({
      expression:
        `!(${isBatchJob}) || !has(object.spec.template.spec.serviceAccountName) || ` +
        `object.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)} || ` +
        `(request.userInfo.username in ${cronjobControllersList} && ` +
        buildRetentionContainerClauses("object.spec.template.spec", retentionImage, false).join(
          " && ",
        ) +
        `)`,
      message: `ServiceAccount ${sa} may only be selected on Jobs created by kube-system:cronjob-controller for release ${releaseName}.`,
    });
    const cronJobClauses = [
      `object.metadata.name == ${celStringLiteral(sa)}`,
      `has(object.metadata.labels)`,
      `object.metadata.labels['app.kubernetes.io/name'] == ${celStringLiteral(releaseName)}`,
      `object.metadata.labels['app.kubernetes.io/component'] == 'retention-cleanup'`,
      `has(object.spec.jobTemplate.spec.template.metadata.labels)`,
      `object.spec.jobTemplate.spec.template.metadata.labels['app.kubernetes.io/name'] == ${celStringLiteral(releaseName)}`,
      `object.spec.jobTemplate.spec.template.metadata.labels['app.kubernetes.io/component'] == 'retention-cleanup'`,
      ...buildRetentionContainerClauses(
        "object.spec.jobTemplate.spec.template.spec",
        retentionImage,
        false,
      ),
    ];
    validations.push({
      expression:
        `!(${isBatchCronJob}) || ` +
        `!has(object.spec.jobTemplate.spec.template.spec.serviceAccountName) || ` +
        `object.spec.jobTemplate.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)} || (` +
        cronJobClauses.join(" && ") +
        `)`,
      message: `ServiceAccount ${sa} may only be selected on release ${releaseName}'s retention-cleanup CronJob contract.`,
    });
  }

  if (reserveCutoverJob) {
    const sa = cutoverServiceAccountName(releaseName);
    const podClauses = [
      `request.userInfo.username in ${podControllersList}`,
      `has(object.metadata.labels)`,
      `object.metadata.labels['app.kubernetes.io/name'] == ${celStringLiteral(releaseName)}`,
      `object.metadata.labels['app.kubernetes.io/component'] == ${celStringLiteral(CUTOVER_JOB_COMPONENT)}`,
      ...buildCutoverContainerClauses(
        "object.spec",
        releaseName,
        cutoverImage,
        emitMetadataConfigMapName,
        true,
      ),
    ];
    validations.push({
      expression:
        `!(${isPodCreateOrUpdate}) || object.spec.serviceAccountName != ${celStringLiteral(sa)} || (` +
        podClauses.join(" && ") +
        `)`,
      message: `ServiceAccount ${sa} may only be used by job-controller Pods running release ${releaseName}'s cutover Job contract.`,
    });
    validations.push({
      expression: `!(${isPodEphemeralContainers}) || object.spec.serviceAccountName != ${celStringLiteral(sa)}`,
      message: `Ephemeral containers may not be attached to Pods using ServiceAccount ${sa}.`,
    });

    const jobContract = buildCutoverContainerClauses(
      "object.spec.template.spec",
      releaseName,
      cutoverImage,
      emitMetadataConfigMapName,
      false,
    ).join(" && ");
    if (allowedCutoverJobCreators && allowedCutoverJobCreators.length > 0) {
      const list = `[${allowedCutoverJobCreators.map(celStringLiteral).join(", ")}]`;
      validations.push({
        expression:
          `!(${isBatchJob}) || !has(object.spec.template.spec.serviceAccountName) || ` +
          `object.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)} || ` +
          `(request.userInfo.username in ${list} && ${jobContract})`,
        message: `ServiceAccount ${sa} may only be selected on cutover Jobs created by an authorized deployer identity.`,
      });
    } else if (helmGated) {
      const prefix =
        `!(${isBatchJob}) || !has(object.spec.template.spec.serviceAccountName) || ` +
        `object.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)} || (`;
      // Render optional `.Values.admission.allowedCutoverJobCreators` via `toJson` inside a YAML
      // literal block scalar (`|-`), so quotes, backslashes, and colons stay valid in both YAML
      // and CEL without nested string escaping.
      const helmCreatorCheck =
        `{{- if and .Values.admission .Values.admission.allowedCutoverJobCreators }}` +
        `request.userInfo.username in [` +
        `{{- range $i, $u := .Values.admission.allowedCutoverJobCreators }}` +
        `{{- if $i }}, {{ end }}{{ $u | toJson }}` +
        `{{- end }}] && {{- end }}`;
      validations.push({
        expression: `${escapeHelmActions(prefix)}${helmCreatorCheck}${escapeHelmActions(`${jobContract})`)}`,
        message: `ServiceAccount ${sa} may only be selected on cutover Jobs matching release ${releaseName}'s cutover contract and authorized creator policy.`,
        rawExpression: true,
      });
    } else {
      validations.push({
        expression:
          `!(${isBatchJob}) || !has(object.spec.template.spec.serviceAccountName) || ` +
          `object.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)} || ` +
          `(${jobContract})`,
        message: `ServiceAccount ${sa} may only be selected on cutover Jobs matching release ${releaseName}'s cutover contract.`,
      });
    }

    // Cutover runs strictly as a per-build batch/v1 Job, never a CronJob; denying CronJobs
    // closes the bypass where a CronJob creator launders Job creation via cronjob-controller.
    validations.push({
      expression:
        `!(${isBatchCronJob}) || ` +
        `!has(object.spec.jobTemplate.spec.template.spec.serviceAccountName) || ` +
        `object.spec.jobTemplate.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)}`,
      message: `ServiceAccount ${sa} may not be selected on CronJobs; release ${releaseName}'s cutover workflow runs only as a per-build Job.`,
    });
  }

  if (reserveDeployJob) {
    const sa = `${releaseName}-deploy-sa`;
    const podClauses = [
      `request.userInfo.username in ${podControllersList}`,
      `has(object.metadata.labels)`,
      `object.metadata.labels['app.kubernetes.io/name'] == ${celStringLiteral(releaseName)}`,
      `object.metadata.labels['app.kubernetes.io/component'] == 'route-ext-job'`,
      ...buildDeployJobContainerClauses("object.spec", releaseName, true),
    ];
    validations.push({
      expression:
        `!(${isPodCreateOrUpdate}) || object.spec.serviceAccountName != ${celStringLiteral(sa)} || (` +
        podClauses.join(" && ") +
        `)`,
      message: `ServiceAccount ${sa} may only be used by job-controller Pods running release ${releaseName}'s route-ext-job contract.`,
    });
    validations.push({
      expression: `!(${isPodEphemeralContainers}) || object.spec.serviceAccountName != ${celStringLiteral(sa)}`,
      message: `Ephemeral containers may not be attached to Pods using ServiceAccount ${sa}.`,
    });

    const jobContract = [
      `has(object.metadata.labels)`,
      `object.metadata.labels['app.kubernetes.io/name'] == ${celStringLiteral(releaseName)}`,
      `object.metadata.labels['app.kubernetes.io/component'] == 'route-ext-job'`,
      ...buildDeployJobContainerClauses("object.spec.template.spec", releaseName, false),
    ].join(" && ");
    if (allowedDeployJobCreators && allowedDeployJobCreators.length > 0) {
      const list = `[${allowedDeployJobCreators.map(celStringLiteral).join(", ")}]`;
      validations.push({
        expression:
          `!(${isBatchJob}) || !has(object.spec.template.spec.serviceAccountName) || ` +
          `object.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)} || ` +
          `(request.userInfo.username in ${list} && ${jobContract})`,
        message: `ServiceAccount ${sa} may only be selected on route-ext Jobs created by an authorized deployer identity.`,
      });
    } else if (helmGated) {
      const prefix =
        `!(${isBatchJob}) || !has(object.spec.template.spec.serviceAccountName) || ` +
        `object.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)} || (`;
      const helmCreatorCheck =
        `{{- if and .Values.admission .Values.admission.allowedDeployJobCreators }}` +
        `request.userInfo.username in [` +
        `{{- range $i, $u := .Values.admission.allowedDeployJobCreators }}` +
        `{{- if $i }}, {{ end }}{{ $u | toJson }}` +
        `{{- end }}] && {{- end }}`;
      validations.push({
        expression: `${escapeHelmActions(prefix)}${helmCreatorCheck}${escapeHelmActions(`${jobContract})`)}`,
        message: `ServiceAccount ${sa} may only be selected on route-ext Jobs matching release ${releaseName}'s contract and authorized creator policy.`,
        rawExpression: true,
      });
    } else {
      validations.push({
        expression:
          `!(${isBatchJob}) || !has(object.spec.template.spec.serviceAccountName) || ` +
          `object.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)} || ` +
          `(${jobContract})`,
        message: `ServiceAccount ${sa} may only be selected on route-ext Jobs matching release ${releaseName}'s contract.`,
      });
    }

    validations.push({
      expression:
        `!(${isBatchCronJob}) || ` +
        `!has(object.spec.jobTemplate.spec.template.spec.serviceAccountName) || ` +
        `object.spec.jobTemplate.spec.template.spec.serviceAccountName != ${celStringLiteral(sa)}`,
      message: `ServiceAccount ${sa} may not be selected on CronJobs; release ${releaseName}'s route-ext registration runs only as a per-build Job.`,
    });
  }

  const validationsYaml = validations
    .map(
      (v) =>
        `    - expression: |-\n        ${v.rawExpression ? v.expression : escapeHelmActions(v.expression)}\n` +
        `      message: ${escapeHelmActions(JSON.stringify(v.message))}`,
    )
    .join("\n");

  const body = `apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: ${policyName}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: lifecycle-admission
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods", "pods/ephemeralcontainers"]
      - apiGroups: ["batch"]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["jobs", "cronjobs"]
  validations:
${validationsYaml}
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: ${policyName}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: lifecycle-admission
spec:
  policyName: ${policyName}
  validationActions: ["Deny"]
  matchResources:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: "${namespace}"
`;

  if (!helmGated) return body;
  return `{{- if and .Values.admission .Values.admission.reserveLifecycleServiceAccounts }}\n${body}{{- end }}\n`;
}
