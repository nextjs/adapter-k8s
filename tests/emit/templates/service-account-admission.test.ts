import { describe, expect, it } from "vitest";
import {
  lifecycleAdmissionPolicyName,
  renderLifecycleServiceAccountAdmission,
} from "../../../src/emit/templates/service-account-admission.js";
import { retentionCleanupServiceAccountName } from "../../../src/emit/templates/retention-cleanup.js";
import { cutoverServiceAccountName } from "../../../src/emit/templates/cutover-job.js";

describe("renderLifecycleServiceAccountAdmission (CWE-266)", () => {
  it("renders ValidatingAdmissionPolicy + Binding reserving both lifecycle ServiceAccounts", () => {
    const yaml = renderLifecycleServiceAccountAdmission({
      releaseName: "my-app",
      namespace: "prod",
      reserveRetentionCleanup: true,
      reserveCutoverJob: true,
      retentionImage: "ghcr.io/example/nextjs-app-ssr@sha256:" + "b".repeat(64),
      cutoverImage: "ghcr.io/next-community/adapter-k8s-cutover@sha256:" + "a".repeat(64),
      allowedCutoverJobCreators: ["system:serviceaccount:argocd:argocd-application-controller"],
    });

    const policyName = lifecycleAdmissionPolicyName("my-app", "prod");
    expect(yaml).toContain("apiVersion: admissionregistration.k8s.io/v1");
    expect(yaml).toContain("kind: ValidatingAdmissionPolicy");
    expect(yaml).toContain("kind: ValidatingAdmissionPolicyBinding");
    expect(yaml).toContain(`name: ${policyName}`);
    expect(yaml).toContain(`policyName: ${policyName}`);
    expect(yaml).toContain('kubernetes.io/metadata.name: "prod"');
    expect(yaml).toContain(retentionCleanupServiceAccountName("my-app"));
    expect(yaml).toContain(cutoverServiceAccountName("my-app"));
    // Enforces controller identity rather than forgeable Pod ownerReferences (H2).
    expect(yaml).not.toContain("ownerReferences");
    expect(yaml).toContain("system:serviceaccount:kube-system:job-controller");
    expect(yaml).toContain("system:serviceaccount:kube-system:cronjob-controller");
    expect(yaml).toContain("system:kube-controller-manager");
    expect(yaml).toContain("system:serviceaccount:argocd:argocd-application-controller");
    expect(yaml).toContain('resources: ["pods", "pods/ephemeralcontainers"]');
    expect(yaml).toContain('resources: ["jobs"]');
    expect(yaml).toContain(
      "has(request.subResource) && request.subResource == 'ephemeralcontainers'",
    );
    expect(yaml).toContain("(!has(request.subResource) || request.subResource == '')");
    expect(yaml).toContain("expression: |-");
    expect(yaml).toContain("size(object.spec.initContainers) == 0");
    // Blocks NODE_OPTIONS / arbitrary env and command/args overrides.
    expect(yaml).toContain("e.name in ['RELEASE_NAME', 'NAMESPACE']");
    expect(yaml).toContain(
      "e.name in ['RELEASE_NAME', 'NAMESPACE', 'EMIT_METADATA_PATH', 'FORCE_PROMOTION']",
    );
    expect(yaml).toContain("sha256:" + "a".repeat(64));
    expect(yaml).toContain("sha256:" + "b".repeat(64));
  });

  it("wraps in Helm values gate and renders toJson creator checks when helmGated is true", () => {
    const yaml = renderLifecycleServiceAccountAdmission({
      releaseName: "my-app",
      namespace: "prod",
      reserveRetentionCleanup: true,
      reserveCutoverJob: true,
      helmGated: true,
    });
    expect(
      yaml.startsWith(
        "{{- if and .Values.admission .Values.admission.reserveLifecycleServiceAccounts }}\n",
      ),
    ).toBe(true);
    expect(yaml).toContain("{{ $u | toJson }}");
    expect(yaml.trimEnd().endsWith("{{- end }}")).toBe(true);
  });

  it("returns empty string when neither ServiceAccount reservation is requested", () => {
    expect(
      renderLifecycleServiceAccountAdmission({
        releaseName: "my-app",
        namespace: "prod",
      }),
    ).toBe("");
  });
});
