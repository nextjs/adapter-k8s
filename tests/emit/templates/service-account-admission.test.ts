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
      cutoverImage: "ghcr.io/next-community/adapter-k8s-cutover@sha256:" + "a".repeat(64),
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
    expect(yaml).toContain("o.apiVersion == 'batch/v1' && o.kind == 'Job'");
    expect(yaml).toContain("size(object.spec.initContainers) == 0");
    expect(yaml).toContain("size(object.spec.ephemeralContainers) == 0");
    expect(yaml).toContain("sha256:" + "a".repeat(64));
  });

  it("wraps in Helm values gate when helmGated is true", () => {
    const yaml = renderLifecycleServiceAccountAdmission({
      releaseName: "my-app",
      namespace: "prod",
      reserveRetentionCleanup: true,
      helmGated: true,
    });
    expect(
      yaml.startsWith(
        "{{- if and .Values.admission .Values.admission.reserveLifecycleServiceAccounts }}\n",
      ),
    ).toBe(true);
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
