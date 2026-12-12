// src/emit/templates/service-account-admission.ts
//
// Kubernetes 1.33+ ValidatingAdmissionPolicy + ValidatingAdmissionPolicyBinding reserving the
// adapter's privileged lifecycle ServiceAccounts (`<release>-retire-<hash>` and
// `<release>-cutover-sa`) exclusively for their legitimate Job-owned Pods.
//
// Why this exists (CWE-266): namespace-scoped RBAC cannot stop another principal with Pod
// creation in the same namespace from specifying `serviceAccountName: <lifecycle-sa>` and
// harvesting its projected token. A cluster-scoped ValidatingAdmissionPolicy enforces that only
// a `batch/v1` Job-owned Pod carrying the expected release labels and container image/command
// may select either identity.
//
// Opt-in in the Helm chart (`admission.reserveLifecycleServiceAccounts: true`) because
// ValidatingAdmissionPolicy objects are cluster-scoped and namespace-only Helm installs lack
// cluster-admin create permissions; GitOps bundles also emit a standalone cluster-admin manifest.
import { createHash } from "node:crypto";
import {
  assertSafeNamespace,
  assertSafeReleaseName,
  escapeHelmActions,
  sanitizeK8sName,
} from "./utils.js";
import { retentionCleanupServiceAccountName } from "./retention-cleanup.js";
import { CUTOVER_JOB_COMPONENT, cutoverServiceAccountName } from "./cutover-job.js";

export interface LifecycleServiceAccountAdmissionOptions {
  releaseName: string;
  namespace: string;
  /** Include the retention-cleanup ServiceAccount reservation rule. */
  reserveRetentionCleanup?: boolean;
  /** Include the GitOps cutover-job ServiceAccount reservation rule. */
  reserveCutoverJob?: boolean;
  /** Optional exact digest-pinned image reference required for the retention-cleanup container. */
  retentionImage?: string;
  /** Optional exact digest-pinned image reference required for the cutover-job container. */
  cutoverImage?: string;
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

/**
 * Render a Kubernetes `admissionregistration.k8s.io/v1` ValidatingAdmissionPolicy +
 * ValidatingAdmissionPolicyBinding that denies any Pod in `namespace` selecting the adapter's
 * lifecycle ServiceAccounts unless it is owned by the expected `batch/v1` Job, carries the
 * expected release/component labels, has zero init/ephemeral containers, and runs the expected
 * container contract.
 */
export function renderLifecycleServiceAccountAdmission(
  options: LifecycleServiceAccountAdmissionOptions,
): string {
  const {
    releaseName,
    namespace,
    reserveRetentionCleanup = false,
    reserveCutoverJob = false,
    retentionImage,
    cutoverImage,
    helmGated = false,
  } = options;
  assertSafeReleaseName(releaseName);
  assertSafeNamespace(namespace);
  if (!reserveRetentionCleanup && !reserveCutoverJob) {
    return "";
  }

  const policyName = lifecycleAdmissionPolicyName(releaseName, namespace);
  const validations: Array<{ expression: string; message: string }> = [];

  if (reserveRetentionCleanup) {
    const sa = retentionCleanupServiceAccountName(releaseName);
    const clauses = [
      `has(object.metadata.ownerReferences)`,
      `object.metadata.ownerReferences.exists(o, o.apiVersion == 'batch/v1' && o.kind == 'Job')`,
      `has(object.metadata.labels)`,
      `object.metadata.labels['app.kubernetes.io/name'] == ${celStringLiteral(releaseName)}`,
      `object.metadata.labels['app.kubernetes.io/component'] == 'retention-cleanup'`,
      `(!has(object.spec.initContainers) || size(object.spec.initContainers) == 0)`,
      `(!has(object.spec.ephemeralContainers) || size(object.spec.ephemeralContainers) == 0)`,
      `size(object.spec.containers) == 1`,
      `object.spec.containers[0].command == ['node', '/app/retention-cleanup.cjs']`,
    ];
    if (retentionImage) {
      clauses.push(`object.spec.containers[0].image == ${celStringLiteral(retentionImage)}`);
    }
    validations.push({
      expression:
        `object.spec.serviceAccountName != ${celStringLiteral(sa)} || (` +
        clauses.join(" && ") +
        `)`,
      message: `ServiceAccount ${sa} is reserved for release ${releaseName}'s retention-cleanup CronJob Pods.`,
    });
  }

  if (reserveCutoverJob) {
    const sa = cutoverServiceAccountName(releaseName);
    const clauses = [
      `has(object.metadata.ownerReferences)`,
      `object.metadata.ownerReferences.exists(o, o.apiVersion == 'batch/v1' && o.kind == 'Job')`,
      `has(object.metadata.labels)`,
      `object.metadata.labels['app.kubernetes.io/name'] == ${celStringLiteral(releaseName)}`,
      `object.metadata.labels['app.kubernetes.io/component'] == ${celStringLiteral(CUTOVER_JOB_COMPONENT)}`,
      `(!has(object.spec.initContainers) || size(object.spec.initContainers) == 0)`,
      `(!has(object.spec.ephemeralContainers) || size(object.spec.ephemeralContainers) == 0)`,
      `size(object.spec.containers) == 1`,
    ];
    if (cutoverImage) {
      clauses.push(`object.spec.containers[0].image == ${celStringLiteral(cutoverImage)}`);
    }
    validations.push({
      expression:
        `object.spec.serviceAccountName != ${celStringLiteral(sa)} || (` +
        clauses.join(" && ") +
        `)`,
      message: `ServiceAccount ${sa} is reserved for release ${releaseName}'s cutover Job Pods.`,
    });
  }

  const validationsYaml = validations
    .map(
      (v) =>
        `    - expression: ${escapeHelmActions(JSON.stringify(v.expression))}\n` +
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
        resources: ["pods"]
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
