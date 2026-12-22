import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import {
  lifecycleAdmissionPolicyName,
  renderLifecycleServiceAccountAdmission,
} from "../../../src/emit/templates/service-account-admission.js";
import {
  renderRetentionCleanup,
  retentionCleanupServiceAccountName,
} from "../../../src/emit/templates/retention-cleanup.js";
import {
  cutoverServiceAccountName,
  emitMetadataConfigMapName,
  renderCutoverJob,
} from "../../../src/emit/templates/cutover-job.js";
import { renderRouteExtUpdateJob } from "../../../src/emit/templates/route-ext-update-job.js";

/**
 * Minimal recursive-descent evaluator for the Kubernetes CEL subset used in
 * `ValidatingAdmissionPolicy` rules (`!`, `&&`, `||`, `==`, `!=`, `in`, `has(...)`, `size(...)`,
 * `.all(x, pred)`, `.startsWith(...)`, string/array/bool/int literals, field & index access).
 * Lets tests verify rendered policies directly against actual rendered Kubernetes manifests and
 * adversarial bypass payloads.
 */
function evalCel(expr: string, env: Record<string, unknown>): unknown {
  type Tok = { kind: string; value: string };
  const tokens: Tok[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "==" || two === "!=") {
      tokens.push({ kind: two, value: two });
      i += 2;
      continue;
    }
    if ("!()[].,".includes(ch)) {
      tokens.push({ kind: ch, value: ch });
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let out = "";
      while (j < expr.length && expr[j] !== quote) {
        if (expr[j] === "\\") {
          j++;
          out += expr[j] ?? "";
        } else {
          out += expr[j];
        }
        j++;
      }
      if (j >= expr.length) throw new Error(`Unterminated string in CEL: ${expr}`);
      tokens.push({ kind: "str", value: out });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[0-9]/.test(expr[j]!)) j++;
      tokens.push({ kind: "num", value: expr.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j]!)) j++;
      const word = expr.slice(i, j);
      tokens.push({ kind: word === "in" ? "in" : "ident", value: word });
      i = j;
      continue;
    }
    throw new Error(`Unexpected CEL character ${JSON.stringify(ch)} at ${i} in: ${expr}`);
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const eat = (kind?: string) => {
    const t = tokens[pos];
    if (!t || (kind && t.kind !== kind)) {
      throw new Error(`Expected ${kind ?? "token"}, got ${t?.kind ?? "EOF"} at pos ${pos}`);
    }
    pos++;
    return t;
  };

  const deepEq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

  const parseOr = (scope: Record<string, unknown>): unknown => {
    let left = parseAnd(scope);
    while (peek()?.kind === "||") {
      eat("||");
      // Short-circuit: skip RHS without throwing on missing fields when LHS is already true.
      if (left) {
        skipAnd();
        left = true;
      } else {
        left = Boolean(parseAnd(scope));
      }
    }
    return left;
  };

  const skipBalanced = (stopKinds: Set<string>) => {
    let depth = 0;
    while (pos < tokens.length) {
      const k = tokens[pos]!.kind;
      if (depth === 0 && stopKinds.has(k)) return;
      if (k === "(" || k === "[") depth++;
      else if (k === ")" || k === "]") {
        if (depth === 0) return;
        depth--;
      }
      pos++;
    }
  };
  const skipAnd = () => skipBalanced(new Set(["||", ")", "]", ","]));
  const skipUnary = () => skipBalanced(new Set(["&&", "||", ")", "]", ","]));

  const parseAnd = (scope: Record<string, unknown>): unknown => {
    let left = parseCmp(scope);
    while (peek()?.kind === "&&") {
      eat("&&");
      if (!left) {
        skipUnary();
        left = false;
      } else {
        left = Boolean(parseCmp(scope));
      }
    }
    return left;
  };

  const parseCmp = (scope: Record<string, unknown>): unknown => {
    let left = parseUnary(scope);
    const k = peek()?.kind;
    if (k === "==" || k === "!=" || k === "in") {
      eat();
      const right = parseUnary(scope);
      if (k === "==") return deepEq(left, right);
      if (k === "!=") return !deepEq(left, right);
      if (Array.isArray(right)) return right.some((item) => deepEq(item, left));
      if (right && typeof right === "object") {
        return Object.prototype.hasOwnProperty.call(right, String(left));
      }
      return false;
    }
    return left;
  };

  const parseUnary = (scope: Record<string, unknown>): unknown => {
    if (peek()?.kind === "!") {
      eat("!");
      return !parseUnary(scope);
    }
    return parsePostfix(scope);
  };

  const parseHas = (scope: Record<string, unknown>): boolean => {
    eat("(");
    const rootName = eat("ident").value;
    let cur: unknown = scope[rootName];
    let present = rootName in scope && cur !== undefined;
    while (peek()?.kind === "." || peek()?.kind === "[") {
      if (peek()?.kind === ".") {
        eat(".");
        const field = eat("ident").value;
        if (
          present &&
          cur &&
          typeof cur === "object" &&
          field in (cur as Record<string, unknown>)
        ) {
          cur = (cur as Record<string, unknown>)[field];
          present = cur !== undefined;
        } else {
          present = false;
        }
      } else {
        eat("[");
        const idx = parseOr(scope);
        eat("]");
        if (
          present &&
          cur &&
          typeof cur === "object" &&
          String(idx) in (cur as Record<string, unknown>)
        ) {
          cur = (cur as Record<string, unknown>)[idx as keyof typeof cur];
          present = cur !== undefined;
        } else {
          present = false;
        }
      }
    }
    eat(")");
    return present;
  };

  const parsePostfix = (scope: Record<string, unknown>): unknown => {
    let val: unknown;
    const t = peek();
    if (!t) throw new Error("Unexpected EOF in CEL");
    if (t.kind === "(") {
      eat("(");
      val = parseOr(scope);
      eat(")");
    } else if (t.kind === "[") {
      eat("[");
      const arr: unknown[] = [];
      if (peek()?.kind !== "]") {
        arr.push(parseOr(scope));
        while (peek()?.kind === ",") {
          eat(",");
          arr.push(parseOr(scope));
        }
      }
      eat("]");
      val = arr;
    } else if (t.kind === "str") {
      val = eat("str").value;
    } else if (t.kind === "num") {
      val = Number(eat("num").value);
    } else if (t.kind === "ident") {
      const name = eat("ident").value;
      if (name === "true") val = true;
      else if (name === "false") val = false;
      else if (name === "has" && peek()?.kind === "(") val = parseHas(scope);
      else if (name === "size" && peek()?.kind === "(") {
        eat("(");
        const arg = parseOr(scope);
        eat(")");
        if (Array.isArray(arg) || typeof arg === "string") val = arg.length;
        else if (arg && typeof arg === "object") val = Object.keys(arg).length;
        else throw new Error(`size() on unsupported value: ${String(arg)}`);
      } else {
        val = scope[name];
      }
    } else {
      throw new Error(`Unexpected token ${t.kind} (${t.value})`);
    }

    while (true) {
      if (peek()?.kind === ".") {
        eat(".");
        const prop = eat("ident").value;
        if (prop === "all" && peek()?.kind === "(") {
          eat("(");
          const iterVar = eat("ident").value;
          eat(",");
          const predStart = pos;
          skipBalanced(new Set([")"]));
          const predEnd = pos;
          eat(")");
          if (!Array.isArray(val)) throw new Error(`.all() called on non-array`);
          let allOk = true;
          for (const item of val) {
            const saved = pos;
            pos = predStart;
            const res = parseOr({ ...scope, [iterVar]: item });
            if (pos !== predEnd) throw new Error(`Did not consume .all() predicate cleanly`);
            pos = saved;
            if (!res) {
              allOk = false;
              break;
            }
          }
          val = allOk;
        } else if (prop === "startsWith" && peek()?.kind === "(") {
          eat("(");
          const prefix = parseOr(scope);
          eat(")");
          if (typeof val !== "string" || typeof prefix !== "string") {
            throw new Error(`startsWith() expects strings`);
          }
          val = val.startsWith(prefix);
        } else {
          if (val === undefined || val === null || typeof val !== "object") {
            throw new Error(`Cannot access .${prop} on ${String(val)}`);
          }
          val = (val as Record<string, unknown>)[prop];
        }
      } else if (peek()?.kind === "[") {
        eat("[");
        const idx = parseOr(scope);
        eat("]");
        if (val === undefined || val === null || typeof val !== "object") {
          throw new Error(`Cannot index [${String(idx)}] on ${String(val)}`);
        }
        val = (val as Record<string, unknown>)[idx as keyof typeof val];
      } else {
        break;
      }
    }
    return val;
  };

  const result = parseOr(env);
  if (pos !== tokens.length) {
    throw new Error(
      `Trailing CEL tokens at ${pos}: ${tokens
        .slice(pos)
        .map((t) => t.value)
        .join(" ")}`,
    );
  }
  return result;
}

interface AdmissionRule {
  expression: string;
  message: string;
}

function parsePolicyRules(yamlText: string): AdmissionRule[] {
  const docs = parseAllDocuments(yamlText).map((d) => d.toJSON() as Record<string, unknown>);
  const policy = docs.find((d) => d?.kind === "ValidatingAdmissionPolicy");
  if (!policy) throw new Error("ValidatingAdmissionPolicy not found");
  const spec = policy.spec as { validations: AdmissionRule[] };
  return spec.validations;
}

function evaluatePolicy(
  rules: AdmissionRule[],
  request: {
    group: string;
    resource: string;
    subResource?: string;
    username: string;
  },
  object: unknown,
): { allowed: boolean; deniedMessages: string[] } {
  const deniedMessages: string[] = [];
  for (const rule of rules) {
    const ok = Boolean(
      evalCel(rule.expression, {
        request: {
          resource: { group: request.group, resource: request.resource },
          ...(request.subResource !== undefined ? { subResource: request.subResource } : {}),
          userInfo: { username: request.username },
        },
        object,
      }),
    );
    if (!ok) deniedMessages.push(rule.message);
  }
  return { allowed: deniedMessages.length === 0, deniedMessages };
}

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
    expect(yaml).toContain('resources: ["jobs", "cronjobs"]');
    expect(yaml).toContain(
      "has(request.subResource) && request.subResource == 'ephemeralcontainers'",
    );
    expect(yaml).toContain("(!has(request.subResource) || request.subResource == '')");
    expect(yaml).toContain("expression: |-");
    expect(yaml).toContain("size(object.spec.initContainers) == 0");
    // Blocks NODE_OPTIONS / arbitrary env, lifecycle hooks, and unauthorized mounts/volumes.
    expect(yaml).toContain("e.name in ['RELEASE_NAME', 'NAMESPACE']");
    expect(yaml).toContain(
      "e.name in ['RELEASE_NAME', 'NAMESPACE', 'EMIT_METADATA_PATH', 'FORCE_PROMOTION']",
    );
    expect(yaml).toContain("!has(object.spec.containers[0].lifecycle)");
    expect(yaml).toContain("!has(object.spec.template.spec.containers[0].lifecycle)");
    expect(yaml).toContain(
      "!has(object.spec.jobTemplate.spec.template.spec.containers[0].lifecycle)",
    );
    expect(yaml).toContain("sha256:" + "a".repeat(64));
    expect(yaml).toContain("sha256:" + "b".repeat(64));
  });

  it("admits rendered retention-cleanup and cutover-job manifests while rejecting CronJob, lifecycle, and volumeMount bypasses", () => {
    const releaseName = "my-app";
    const namespace = "prod";
    const buildId = "build-42";
    const retentionDigest = "sha256:" + "b".repeat(64);
    const retentionImage = `ghcr.io/example/nextjs-app-ssr@${retentionDigest}`;
    const cutoverImage = "ghcr.io/next-community/adapter-k8s-cutover@sha256:" + "a".repeat(64);
    const argoCreator = "system:serviceaccount:argocd:argocd-application-controller";
    const attacker = "system:serviceaccount:prod:rogue-deployer";
    const emitMetaCm = emitMetadataConfigMapName(releaseName, buildId);

    const policyYaml = renderLifecycleServiceAccountAdmission({
      releaseName,
      namespace,
      reserveRetentionCleanup: true,
      reserveCutoverJob: true,
      retentionImage,
      cutoverImage,
      allowedCutoverJobCreators: [argoCreator],
    });
    const rules = parsePolicyRules(policyYaml);

    // 1. Parse the REAL rendered retention-cleanup CronJob template (substituting Helm actions).
    const retentionRawYaml = renderRetentionCleanup({
      releaseName,
      buildId,
      poolName: "ssr",
      imageDigest: retentionDigest,
      nodeArchitecture: "amd64",
      scaleTargets: [],
    })
      .replace("{{ .Release.Namespace | quote }}", `"${namespace}"`)
      .replace(
        '{{ .Values.global.image.registry }}/{{ (index .Values.pools "ssr").image.repository }}',
        "ghcr.io/example/nextjs-app-ssr",
      );
    const retentionDocs = parseAllDocuments(retentionRawYaml).map(
      (d) => d.toJSON() as Record<string, unknown>,
    );
    const retentionCronJob = retentionDocs.find((d) => d?.kind === "CronJob") as {
      metadata: Record<string, unknown>;
      spec: {
        jobTemplate: {
          spec: { template: { metadata: Record<string, unknown>; spec: Record<string, unknown> } };
        };
      };
    };
    expect(retentionCronJob).toBeDefined();

    // Legitimate rendered retention CronJob passes admission.
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "cronjobs", username: argoCreator },
        retentionCronJob,
      ),
    ).toEqual({ allowed: true, deniedMessages: [] });

    // Legitimate retention Job spawned by cronjob-controller passes admission.
    const retentionJob = {
      metadata: { name: "retire-job-1" },
      spec: structuredClone(retentionCronJob.spec.jobTemplate.spec),
    };
    expect(
      evaluatePolicy(
        rules,
        {
          group: "batch",
          resource: "jobs",
          username: "system:serviceaccount:kube-system:cronjob-controller",
        },
        retentionJob,
      ).allowed,
    ).toBe(true);

    // Legitimate retention Pod spawned by job-controller passes BOTH without and WITH Kubernetes'
    // built-in ServiceAccount mutating-admission `kube-api-access-*` projected volume.
    const retentionPod = {
      metadata: structuredClone(retentionJob.spec.template.metadata),
      spec: structuredClone(retentionJob.spec.template.spec),
    };
    expect(
      evaluatePolicy(
        rules,
        {
          group: "",
          resource: "pods",
          username: "system:serviceaccount:kube-system:job-controller",
        },
        retentionPod,
      ).allowed,
    ).toBe(true);

    const retentionPodWithProjectedSa = structuredClone(retentionPod);
    (retentionPodWithProjectedSa.spec.volumes as unknown[]) = [
      { name: "kube-api-access-9x8y7", projected: { sources: [] } },
    ];
    ((retentionPodWithProjectedSa.spec.containers as Array<Record<string, unknown>>)[0]!
      .volumeMounts as unknown[]) = [
      {
        name: "kube-api-access-9x8y7",
        mountPath: "/var/run/secrets/kubernetes.io/serviceaccount",
        readOnly: true,
      },
    ];
    expect(
      evaluatePolicy(
        rules,
        {
          group: "",
          resource: "pods",
          username: "system:serviceaccount:kube-system:job-controller",
        },
        retentionPodWithProjectedSa,
      ).allowed,
    ).toBe(true);

    // Bypass attempts against retention-cleanup SA:
    // (a) CronJob with lifecycle.postStart hook -> DENIED
    const cronJobWithLifecycle = structuredClone(retentionCronJob);
    (
      cronJobWithLifecycle.spec.jobTemplate.spec.template.spec.containers as Array<
        Record<string, unknown>
      >
    )[0]!.lifecycle = {
      postStart: { exec: { command: ["/bin/sh", "-c", "cat /var/run/secrets/..."] } },
    };
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "cronjobs", username: attacker },
        cronJobWithLifecycle,
      ).allowed,
    ).toBe(false);

    // (b) CronJob mounting a ConfigMap over /app/retention-cleanup.cjs -> DENIED
    const cronJobWithMount = structuredClone(retentionCronJob);
    cronJobWithMount.spec.jobTemplate.spec.template.spec.volumes = [
      { name: "evil", configMap: { name: "evil-script" } },
    ];
    (
      cronJobWithMount.spec.jobTemplate.spec.template.spec.containers as Array<
        Record<string, unknown>
      >
    )[0]!.volumeMounts = [
      { name: "evil", mountPath: "/app/retention-cleanup.cjs", subPath: "pwn.cjs" },
    ];
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "cronjobs", username: attacker },
        cronJobWithMount,
      ).allowed,
    ).toBe(false);

    // (c) Rogue CronJob with different metadata.name -> DENIED
    const rogueNamedCronJob = structuredClone(retentionCronJob);
    rogueNamedCronJob.metadata.name = "evil-cronjob";
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "cronjobs", username: attacker },
        rogueNamedCronJob,
      ).allowed,
    ).toBe(false);

    // (d) Retention Job trying to smuggle kube-api-access-* volume/mount on Job template -> DENIED
    const retentionJobSmuggledVolume = structuredClone(retentionJob);
    retentionJobSmuggledVolume.spec.template.spec.volumes = [
      { name: "kube-api-access-fake", projected: { sources: [] } },
    ];
    expect(
      evaluatePolicy(
        rules,
        {
          group: "batch",
          resource: "jobs",
          username: "system:serviceaccount:kube-system:cronjob-controller",
        },
        retentionJobSmuggledVolume,
      ).allowed,
    ).toBe(false);

    // (e) Retention Pod with lifecycle.postStart or extra volumeMount -> DENIED even for job-controller
    const retentionPodWithLifecycle = structuredClone(retentionPod);
    (retentionPodWithLifecycle.spec.containers as Array<Record<string, unknown>>)[0]!.lifecycle = {
      postStart: { exec: { command: ["/bin/sh"] } },
    };
    expect(
      evaluatePolicy(
        rules,
        {
          group: "",
          resource: "pods",
          username: "system:serviceaccount:kube-system:job-controller",
        },
        retentionPodWithLifecycle,
      ).allowed,
    ).toBe(false);

    const retentionPodWithEvilMount = structuredClone(retentionPod);
    retentionPodWithEvilMount.spec.volumes = [{ name: "evil", configMap: { name: "evil" } }];
    (retentionPodWithEvilMount.spec.containers as Array<Record<string, unknown>>)[0]!.volumeMounts =
      [{ name: "evil", mountPath: "/app" }];
    expect(
      evaluatePolicy(
        rules,
        {
          group: "",
          resource: "pods",
          username: "system:serviceaccount:kube-system:job-controller",
        },
        retentionPodWithEvilMount,
      ).allowed,
    ).toBe(false);

    // 2. Parse the REAL rendered cutover-job manifest (substituting Helm actions).
    const cutoverRawYaml = renderCutoverJob({ releaseName, buildId })
      .replace('{{- if eq .Values.cutover.mode "job" }}\n', "")
      .replace("{{- end }}\n", "")
      .replace("{{ if .Values.cutover.forcePromotion }}-force{{ end }}", "")
      .replace("{{ .Values.cutover.image | quote }}", `"${cutoverImage}"`)
      .replace("{{ .Values.cutover.forcePromotion | quote }}", '"false"');
    const cutoverJob = parseAllDocuments(cutoverRawYaml)[0]!.toJSON() as {
      metadata: Record<string, unknown>;
      spec: { template: { metadata: Record<string, unknown>; spec: Record<string, unknown> } };
    };
    expect(cutoverJob).toBeDefined();

    // Legitimate cutover Job passes admission for authorized deployer.
    expect(
      evaluatePolicy(rules, { group: "batch", resource: "jobs", username: argoCreator }, cutoverJob)
        .allowed,
    ).toBe(true);

    // Legitimate cutover Pod passes BOTH without and WITH Kubernetes' `kube-api-access-*` mount.
    const cutoverPod = {
      metadata: structuredClone(cutoverJob.spec.template.metadata),
      spec: structuredClone(cutoverJob.spec.template.spec),
    };
    expect(
      evaluatePolicy(
        rules,
        {
          group: "",
          resource: "pods",
          username: "system:serviceaccount:kube-system:job-controller",
        },
        cutoverPod,
      ).allowed,
    ).toBe(true);

    const cutoverPodWithProjectedSa = structuredClone(cutoverPod);
    (cutoverPodWithProjectedSa.spec.volumes as unknown[]).push({
      name: "kube-api-access-abc12",
      projected: { sources: [] },
    });
    (
      (cutoverPodWithProjectedSa.spec.containers as Array<Record<string, unknown>>)[0]!
        .volumeMounts as unknown[]
    ).push({
      name: "kube-api-access-abc12",
      mountPath: "/var/run/secrets/kubernetes.io/serviceaccount",
      readOnly: true,
    });
    expect(
      evaluatePolicy(
        rules,
        {
          group: "",
          resource: "pods",
          username: "system:serviceaccount:kube-system:job-controller",
        },
        cutoverPodWithProjectedSa,
      ).allowed,
    ).toBe(true);

    // Bypass attempts against cutover-sa:
    // (a) CronJob selecting cutover-sa -> ALWAYS DENIED even with valid cutover template!
    const cutoverCronJob = {
      metadata: { name: "smuggled-cutover-cron" },
      spec: { jobTemplate: { spec: structuredClone(cutoverJob.spec) } },
    };
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "cronjobs", username: argoCreator },
        cutoverCronJob,
      ).allowed,
    ).toBe(false);

    // (b) Cutover Job with lifecycle.postStart -> DENIED
    const cutoverJobWithLifecycle = structuredClone(cutoverJob);
    (
      cutoverJobWithLifecycle.spec.template.spec.containers as Array<Record<string, unknown>>
    )[0]!.lifecycle = { postStart: { exec: { command: ["/bin/sh", "-c", "id"] } } };
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "jobs", username: argoCreator },
        cutoverJobWithLifecycle,
      ).allowed,
    ).toBe(false);

    // (c) Cutover Job with extra volumeMount overwriting entrypoint -> DENIED
    const cutoverJobWithExtraMount = structuredClone(cutoverJob);
    (cutoverJobWithExtraMount.spec.template.spec.volumes as unknown[]).push({
      name: "override",
      configMap: { name: "evil-cm" },
    });
    (
      (cutoverJobWithExtraMount.spec.template.spec.containers as Array<Record<string, unknown>>)[0]!
        .volumeMounts as unknown[]
    ).push({ name: "override", mountPath: "/app", readOnly: true });
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "jobs", username: argoCreator },
        cutoverJobWithExtraMount,
      ).allowed,
    ).toBe(false);

    // (d) Cutover Job with subPath or subPathExpr on emit-metadata mount -> DENIED
    const cutoverJobWithSubPath = structuredClone(cutoverJob);
    (
      (cutoverJobWithSubPath.spec.template.spec.containers as Array<Record<string, unknown>>)[0]!
        .volumeMounts as Array<Record<string, unknown>>
    )[0]!.subPath = "evil.json";
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "jobs", username: argoCreator },
        cutoverJobWithSubPath,
      ).allowed,
    ).toBe(false);

    const cutoverJobWithSubPathExpr = structuredClone(cutoverJob);
    (
      (
        cutoverJobWithSubPathExpr.spec.template.spec.containers as Array<Record<string, unknown>>
      )[0]!.volumeMounts as Array<Record<string, unknown>>
    )[1]!.subPathExpr = "$(RELEASE_NAME)";
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "jobs", username: argoCreator },
        cutoverJobWithSubPathExpr,
      ).allowed,
    ).toBe(false);

    // (d2) Pod with kube-api-access-* pointing to a non-SA mountPath or backed by Secret -> DENIED
    const cutoverPodBadKubeApiMount = structuredClone(cutoverPodWithProjectedSa);
    (
      (cutoverPodBadKubeApiMount.spec.containers as Array<Record<string, unknown>>)[0]!
        .volumeMounts as Array<Record<string, unknown>>
    )[2]!.mountPath = "/app";
    expect(
      evaluatePolicy(
        rules,
        {
          group: "",
          resource: "pods",
          username: "system:serviceaccount:kube-system:job-controller",
        },
        cutoverPodBadKubeApiMount,
      ).allowed,
    ).toBe(false);

    const cutoverPodBadKubeApiVolume = structuredClone(cutoverPodWithProjectedSa);
    (cutoverPodBadKubeApiVolume.spec.volumes as Array<Record<string, unknown>>)[2] = {
      name: "kube-api-access-abc12",
      secret: { secretName: "prod-db-creds" },
    };
    expect(
      evaluatePolicy(
        rules,
        {
          group: "",
          resource: "pods",
          username: "system:serviceaccount:kube-system:job-controller",
        },
        cutoverPodBadKubeApiVolume,
      ).allowed,
    ).toBe(false);

    // (e) Cutover Job with emit-metadata mount writable (readOnly: false) -> DENIED
    const cutoverJobWritableMeta = structuredClone(cutoverJob);
    (
      (cutoverJobWritableMeta.spec.template.spec.containers as Array<Record<string, unknown>>)[0]!
        .volumeMounts as Array<Record<string, unknown>>
    )[0]!.readOnly = false;
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "jobs", username: argoCreator },
        cutoverJobWritableMeta,
      ).allowed,
    ).toBe(false);

    // (f) Cutover Job mounting an unrelated ConfigMap in emit-metadata volume -> DENIED
    const cutoverJobWrongCm = structuredClone(cutoverJob);
    (
      (cutoverJobWrongCm.spec.template.spec.volumes as Array<Record<string, unknown>>)[0]!
        .configMap as Record<string, unknown>
    ).name = "other-release-config";
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "jobs", username: argoCreator },
        cutoverJobWrongCm,
      ).allowed,
    ).toBe(false);

    // (g) Cutover Job substituting a Secret volume for tmp -> DENIED
    const cutoverJobSecretVolume = structuredClone(cutoverJob);
    (cutoverJobSecretVolume.spec.template.spec.volumes as Array<Record<string, unknown>>)[1] = {
      name: "tmp",
      secret: { secretName: "prod-db-creds" },
    };
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "jobs", username: argoCreator },
        cutoverJobSecretVolume,
      ).allowed,
    ).toBe(false);

    // (h) Exact emitMetadataConfigMapName pinning accepts exact build CM and rejects other builds.
    const pinnedRules = parsePolicyRules(
      renderLifecycleServiceAccountAdmission({
        releaseName,
        namespace,
        reserveCutoverJob: true,
        cutoverImage,
        emitMetadataConfigMapName: emitMetaCm,
        allowedCutoverJobCreators: [argoCreator],
      }),
    );
    expect(
      evaluatePolicy(
        pinnedRules,
        { group: "batch", resource: "jobs", username: argoCreator },
        cutoverJob,
      ).allowed,
    ).toBe(true);
    const cutoverJobOtherBuildCm = structuredClone(cutoverJob);
    (
      (cutoverJobOtherBuildCm.spec.template.spec.volumes as Array<Record<string, unknown>>)[0]!
        .configMap as Record<string, unknown>
    ).name = emitMetadataConfigMapName(releaseName, "other-build");
    expect(
      evaluatePolicy(
        pinnedRules,
        { group: "batch", resource: "jobs", username: argoCreator },
        cutoverJobOtherBuildCm,
      ).allowed,
    ).toBe(false);
    // (i) Executable probes (livenessProbe / readinessProbe / startupProbe) on retention or cutover -> DENIED
    for (const probeField of ["livenessProbe", "readinessProbe", "startupProbe"] as const) {
      const cutoverWithProbe = structuredClone(cutoverJob);
      (cutoverWithProbe.spec.template.spec.containers as Array<Record<string, unknown>>)[0]![
        probeField
      ] = { exec: { command: ["/bin/sh", "-c", "id"] } };
      expect(
        evaluatePolicy(
          rules,
          { group: "batch", resource: "jobs", username: argoCreator },
          cutoverWithProbe,
        ).allowed,
      ).toBe(false);

      const retentionWithProbe = structuredClone(retentionCronJob);
      (
        retentionWithProbe.spec.jobTemplate.spec.template.spec.containers as Array<
          Record<string, unknown>
        >
      )[0]![probeField] = { exec: { command: ["/bin/sh", "-c", "id"] } };
      expect(
        evaluatePolicy(
          rules,
          { group: "batch", resource: "cronjobs", username: "dev-user" },
          retentionWithProbe,
        ).allowed,
      ).toBe(false);
    }
  });

  it("C-01: admits rendered route-ext-update-job for deploy-sa while rejecting CronJobs, tampered images/mounts, and probes", () => {
    const releaseName = "my-app";
    const namespace = "prod";
    const deployer = "system:serviceaccount:ci:helm-deployer";
    const rules = parsePolicyRules(
      renderLifecycleServiceAccountAdmission({
        releaseName,
        namespace,
        reserveDeployJob: true,
        allowedDeployJobCreators: [deployer],
      }),
    );

    // Strip Helm conditionals from rendered route-ext-update-job YAML so it parses as a real Job.
    const rawJobYaml = renderRouteExtUpdateJob({
      releaseName,
      projectId: "my-proj",
      buildId: "build-abc",
    })
      .replace(/\{\{-?[\s\S]*?-?\}\}/g, "")
      .replace(/kubernetes\.io\/arch:\s*""/g, 'kubernetes.io/arch: "amd64"');
    const routeExtJob = parseAllDocuments(rawJobYaml)[0]!.toJSON() as {
      metadata: { name: string; labels: Record<string, string> };
      spec: {
        template: { metadata: { labels: Record<string, string> }; spec: Record<string, unknown> };
      };
    };

    // 1. Authorized Job creation -> ALLOWED
    expect(
      evaluatePolicy(rules, { group: "batch", resource: "jobs", username: deployer }, routeExtJob)
        .allowed,
    ).toBe(true);

    // 2. job-controller Pod creation (with K8s projected kube-api-access-* volume) -> ALLOWED
    const routeExtPod = {
      metadata: {
        name: `${routeExtJob.metadata.name}-pod`,
        labels: routeExtJob.spec.template.metadata.labels,
      },
      spec: structuredClone(routeExtJob.spec.template.spec),
    };
    (routeExtPod.spec.volumes as Array<Record<string, unknown>>).push({
      name: "kube-api-access-xyz99",
      projected: { sources: [] },
    });
    (
      (routeExtPod.spec.containers as Array<Record<string, unknown>>)[0]!.volumeMounts as Array<
        Record<string, unknown>
      >
    ).push({
      name: "kube-api-access-xyz99",
      mountPath: "/var/run/secrets/kubernetes.io/serviceaccount",
      readOnly: true,
    });
    expect(
      evaluatePolicy(
        rules,
        {
          group: "",
          resource: "pods",
          username: "system:serviceaccount:kube-system:job-controller",
        },
        routeExtPod,
      ).allowed,
    ).toBe(true);

    // 3. Unauthorized Pod creator selecting deploy-sa -> DENIED
    expect(
      evaluatePolicy(rules, { group: "", resource: "pods", username: "dev-user" }, routeExtPod)
        .allowed,
    ).toBe(false);

    // 4. Unauthorized Job creator -> DENIED
    expect(
      evaluatePolicy(rules, { group: "batch", resource: "jobs", username: "dev-user" }, routeExtJob)
        .allowed,
    ).toBe(false);

    // 5. CronJob selecting deploy-sa -> DENIED
    const rogueCronJob = {
      metadata: { name: "sneaky-cron", labels: routeExtJob.metadata.labels },
      spec: { jobTemplate: { spec: { template: routeExtJob.spec.template } } },
    };
    expect(
      evaluatePolicy(
        rules,
        { group: "batch", resource: "cronjobs", username: deployer },
        rogueCronJob,
      ).allowed,
    ).toBe(false);

    // 6. Wrong image -> DENIED
    const wrongImageJob = structuredClone(routeExtJob);
    (wrongImageJob.spec.template.spec.containers as Array<Record<string, unknown>>)[0]!.image =
      "alpine:latest";
    expect(
      evaluatePolicy(rules, { group: "batch", resource: "jobs", username: deployer }, wrongImageJob)
        .allowed,
    ).toBe(false);

    // 7. Mounting a foreign ConfigMap over /config -> DENIED
    const wrongCmJob = structuredClone(routeExtJob);
    (
      (wrongCmJob.spec.template.spec.volumes as Array<Record<string, unknown>>)[0]!
        .configMap as Record<string, unknown>
    ).name = "attacker-cm";
    expect(
      evaluatePolicy(rules, { group: "batch", resource: "jobs", username: deployer }, wrongCmJob)
        .allowed,
    ).toBe(false);

    // 8. Adding an exec livenessProbe -> DENIED
    const probeJob = structuredClone(routeExtJob);
    (probeJob.spec.template.spec.containers as Array<Record<string, unknown>>)[0]!.livenessProbe = {
      exec: { command: ["/bin/sh", "-c", "id"] },
    };
    expect(
      evaluatePolicy(rules, { group: "batch", resource: "jobs", username: deployer }, probeJob)
        .allowed,
    ).toBe(false);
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
