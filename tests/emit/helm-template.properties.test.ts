import { fc, it } from "@fast-check/vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect } from "vitest";
import { parseAllDocuments } from "yaml";
import { generateHelmChart } from "../../src/emit/helm.js";
import {
  RESERVED_ENV_NAMES,
  findEmittedNameCollision,
  sanitizeK8sName,
} from "../../src/emit/templates/utils.js";
import {
  compileTarget,
  defineTarget,
  ingressExposure,
  kubernetesCluster,
} from "../../src/target/index.js";
import type {
  EnvValue,
  HostConfig,
  K8sAdapterConfig,
  PoolDefinition,
  RoutingManifest,
} from "../../src/types.js";

function findHelmBinary(): string | null {
  try {
    execFileSync("helm", ["version", "--short"], { encoding: "utf8", stdio: "pipe" });
    return "helm";
  } catch {
    return null;
  }
}

const HELM = findHelmBinary();
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DEFAULT_NETPOL_VALUES = [
  "global:",
  "  networkPolicy:",
  '    podCidrs: ["10.244.0.0/16"]',
  '    nodeCidrs: ["10.0.0.0/16"]',
  "    strict: true",
  "",
].join("\n");

function renderChartWithHelm(
  releaseName: string,
  files: Record<string, string>,
  extraValuesYaml?: string,
  namespace?: string,
): Record<string, unknown>[] {
  const root = mkdtempSync(path.join(tmpdir(), "adapter-k8s-helm-fuzz-"));
  tempDirs.push(root);
  try {
    for (const [relativePath, body] of Object.entries(files)) {
      const filePath = path.join(root, relativePath);
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, body);
    }
    const args = ["template", releaseName, root];
    if (namespace) {
      args.push("--namespace", namespace);
    }
    if (extraValuesYaml) {
      const valuesPath = path.join(root, "extra-values.yaml");
      writeFileSync(valuesPath, extraValuesYaml);
      args.push("--values", valuesPath);
    }
    const rendered = execFileSync(HELM!, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const docs = parseAllDocuments(rendered, { version: "1.1" });
    for (const doc of docs) {
      expect(doc.errors, `YAML 1.1 parse errors for release=${releaseName}:\n${rendered}`).toEqual(
        [],
      );
    }
    return docs
      .map((d) => d.toJS() as Record<string, unknown> | null)
      .filter((d): d is Record<string, unknown> => d !== null && typeof d === "object");
  } finally {
    rmSync(root, { recursive: true, force: true });
    const idx = tempDirs.indexOf(root);
    if (idx !== -1) tempDirs.splice(idx, 1);
  }
}

function assertStringMap(obj: unknown, label: string): void {
  if (!obj || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    expect(typeof k, `${label} key ${String(k)} must be string`).toBe("string");
    expect(
      typeof v,
      `${label}.${k} must parse as YAML 1.1 string, got ${typeof v} (${JSON.stringify(v)})`,
    ).toBe("string");
  }
}

function assertAllManifestInvariants(
  docs: Record<string, unknown>[],
  opts: {
    releaseName: string;
    pools: string[];
    buildId: string;
    topEnv: Record<string, EnvValue>;
    poolEnvs: Record<string, Record<string, EnvValue>>;
    deploymentId?: string;
    hasRoutingTier: boolean;
    routingManifestHeaderValue?: string;
    valkeyPassword?: string;
  },
): void {
  expect(docs.length).toBeGreaterThan(0);

  const deployments = new Map<
    string,
    {
      selector: Record<string, string>;
      podLabels: Record<string, string>;
      containers: Array<Record<string, unknown>>;
    }
  >();
  const services: Array<{ name: string; selector: Record<string, unknown> }> = [];
  const hpas: Array<{
    name: string;
    targetName: string;
    minReplicas: unknown;
    maxReplicas: unknown;
  }> = [];

  for (const doc of docs) {
    const kind = doc.kind;
    expect(typeof kind, "document kind must be string").toBe("string");
    const meta = doc.metadata as Record<string, unknown> | undefined;
    if (meta) {
      if (meta.name !== undefined) {
        expect(typeof meta.name, `${String(kind)} metadata.name`).toBe("string");
      }
      assertStringMap(meta.labels, `${String(kind)}(${String(meta.name)}).metadata.labels`);
      assertStringMap(
        meta.annotations,
        `${String(kind)}(${String(meta.name)}).metadata.annotations`,
      );
    }

    if (kind === "Deployment") {
      const spec = doc.spec as Record<string, unknown>;
      const selector = (spec.selector as Record<string, unknown>)?.matchLabels as Record<
        string,
        unknown
      >;
      const template = spec.template as Record<string, unknown>;
      const podMeta = template.metadata as Record<string, unknown>;
      const podSpec = template.spec as Record<string, unknown>;
      assertStringMap(selector, `Deployment(${String(meta?.name)}).spec.selector.matchLabels`);
      assertStringMap(
        podMeta.labels,
        `Deployment(${String(meta?.name)}).spec.template.metadata.labels`,
      );
      assertStringMap(
        podMeta.annotations,
        `Deployment(${String(meta?.name)}).spec.template.metadata.annotations`,
      );
      // Deployment pod template labels must satisfy its own selector.
      for (const [k, v] of Object.entries(selector)) {
        expect((podMeta.labels as Record<string, unknown>)[k]).toBe(v);
      }
      const pullSecrets = podSpec.imagePullSecrets as Array<Record<string, unknown>> | undefined;
      if (pullSecrets) {
        for (const ps of pullSecrets) {
          expect(typeof ps.name, `Deployment(${String(meta?.name)}).imagePullSecrets.name`).toBe(
            "string",
          );
        }
      }
      const containers = (podSpec.containers as Array<Record<string, unknown>>) ?? [];
      for (const c of containers) {
        expect(typeof c.name).toBe("string");
        expect(typeof c.image).toBe("string");
        const envList = (c.env as Array<Record<string, unknown>>) ?? [];
        for (const entry of envList) {
          expect(
            typeof entry.name,
            `Deployment(${String(meta?.name)}).container(${String(c.name)}).env.name`,
          ).toBe("string");
          if (entry.value !== undefined) {
            expect(
              typeof entry.value,
              `Deployment(${String(meta?.name)}).container(${String(c.name)}).env[${String(entry.name)}].value must be string, got ${typeof entry.value} (${JSON.stringify(entry.value)})`,
            ).toBe("string");
            expect(Number.isNaN(entry.value)).toBe(false);
          }
          if (entry.valueFrom && typeof entry.valueFrom === "object") {
            const vf = entry.valueFrom as Record<string, Record<string, unknown>>;
            const ref = vf.secretKeyRef ?? vf.configMapKeyRef;
            if (ref) {
              expect(typeof ref.name).toBe("string");
              expect(typeof ref.key).toBe("string");
            }
          }
        }
      }
      deployments.set(String(meta?.name), {
        selector: selector as Record<string, string>,
        podLabels: podMeta.labels as Record<string, string>,
        containers,
      });
    } else if (kind === "CronJob") {
      const podTemplate = (
        ((doc.spec as Record<string, unknown>).jobTemplate as Record<string, unknown>)
          .spec as Record<string, unknown>
      ).template as Record<string, unknown>;
      const podMeta = podTemplate.metadata as Record<string, unknown>;
      const podSpec = podTemplate.spec as Record<string, unknown>;
      assertStringMap(podMeta.labels, `CronJob(${String(meta?.name)}).pod.labels`);
      const pullSecrets = podSpec.imagePullSecrets as Array<Record<string, unknown>> | undefined;
      if (pullSecrets) {
        for (const ps of pullSecrets) expect(typeof ps.name).toBe("string");
      }
      for (const c of (podSpec.containers as Array<Record<string, unknown>>) ?? []) {
        for (const entry of (c.env as Array<Record<string, unknown>>) ?? []) {
          expect(typeof entry.name).toBe("string");
          if (entry.value !== undefined) expect(typeof entry.value).toBe("string");
        }
      }
    } else if (kind === "Service") {
      const spec = doc.spec as Record<string, unknown>;
      assertStringMap(spec.selector, `Service(${String(meta?.name)}).spec.selector`);
      services.push({
        name: String(meta?.name),
        selector: (spec.selector as Record<string, unknown>) ?? {},
      });
    } else if (kind === "HorizontalPodAutoscaler") {
      const spec = doc.spec as Record<string, unknown>;
      const ref = spec.scaleTargetRef as Record<string, unknown>;
      expect(typeof ref.name).toBe("string");
      hpas.push({
        name: String(meta?.name),
        targetName: String(ref.name),
        minReplicas: spec.minReplicas,
        maxReplicas: spec.maxReplicas,
      });
    } else if (kind === "ConfigMap") {
      assertStringMap(doc.data, `ConfigMap(${String(meta?.name)}).data`);
      const data = doc.data as Record<string, string> | undefined;
      if (data?.["routing-manifest.json"] && opts.routingManifestHeaderValue !== undefined) {
        const parsed = JSON.parse(data["routing-manifest.json"]) as RoutingManifest;
        const headerVal = parsed.routeGraph.beforeMiddleware[0]?.headers?.["x-template-probe"];
        expect(headerVal).toBe(opts.routingManifestHeaderValue);
      }
    } else if (kind === "Secret") {
      assertStringMap(doc.stringData, `Secret(${String(meta?.name)}).stringData`);
      const sd = doc.stringData as Record<string, string> | undefined;
      if (meta?.name === `${opts.releaseName}-valkey` && opts.valkeyPassword !== undefined) {
        expect(sd?.auth).toBe(opts.valkeyPassword);
      }
    } else if (kind === "RoleBinding") {
      const subjects = (doc.subjects as Array<Record<string, unknown>>) ?? [];
      for (const s of subjects) {
        expect(typeof s.name, `RoleBinding(${String(meta?.name)}).subjects[].name`).toBe("string");
        if (s.namespace !== undefined) {
          expect(
            typeof s.namespace,
            `RoleBinding(${String(meta?.name)}).subjects[].namespace must be string, got ${typeof s.namespace}`,
          ).toBe("string");
        }
      }
    } else if (kind === "NetworkPolicy") {
      const spec = doc.spec as Record<string, unknown>;
      const podSelector = (spec.podSelector as Record<string, unknown>)?.matchLabels;
      assertStringMap(
        podSelector,
        `NetworkPolicy(${String(meta?.name)}).spec.podSelector.matchLabels`,
      );
      const ingress = (spec.ingress as Array<Record<string, unknown>>) ?? [];
      for (const rule of ingress) {
        for (const peer of (rule.from as Array<Record<string, unknown>>) ?? []) {
          const peerPodLabels = (peer.podSelector as Record<string, unknown> | undefined)
            ?.matchLabels;
          assertStringMap(
            peerPodLabels,
            `NetworkPolicy(${String(meta?.name)}).ingress.from.podSelector.matchLabels`,
          );
          const peerNsLabels = (peer.namespaceSelector as Record<string, unknown> | undefined)
            ?.matchLabels;
          assertStringMap(
            peerNsLabels,
            `NetworkPolicy(${String(meta?.name)}).ingress.from.namespaceSelector.matchLabels`,
          );
        }
      }
    } else if (kind === "HTTPRoute") {
      const spec = doc.spec as Record<string, unknown>;
      const hostnames = (spec.hostnames as unknown[]) ?? [];
      for (const h of hostnames) expect(typeof h).toBe("string");
      for (const rule of (spec.rules as Array<Record<string, unknown>>) ?? []) {
        for (const match of (rule.matches as Array<Record<string, unknown>>) ?? []) {
          for (const hdr of (match.headers as Array<Record<string, unknown>>) ?? []) {
            expect(typeof hdr.value).toBe("string");
          }
        }
        for (const ref of (rule.backendRefs as Array<Record<string, unknown>>) ?? []) {
          expect(typeof ref.name, `HTTPRoute backendRefs[].name`).toBe("string");
        }
      }
    }
  }

  // Invariant 3: EVERY Service selector must match at least one emitted Deployment's pod labels.
  expect(services.length).toBeGreaterThan(0);
  for (const svc of services) {
    const selectorEntries = Object.entries(svc.selector);
    expect(
      selectorEntries.length,
      `Service ${svc.name} must have a non-empty selector`,
    ).toBeGreaterThan(0);
    const matched = [...deployments.values()].some((dep) =>
      selectorEntries.every(([k, v]) => dep.podLabels[k] === v),
    );
    expect(
      matched,
      `Service "${svc.name}" selector ${JSON.stringify(svc.selector)} does not match any Deployment pod labels`,
    ).toBe(true);
  }

  // HPA invariants: minReplicas <= maxReplicas, maxReplicas >= 1, and scaleTargetRef exists.
  expect(hpas.length).toBeGreaterThan(0);
  for (const hpa of hpas) {
    expect(typeof hpa.maxReplicas, `HPA ${hpa.name} maxReplicas`).toBe("number");
    expect(Number.isInteger(hpa.maxReplicas)).toBe(true);
    expect(hpa.maxReplicas as number).toBeGreaterThanOrEqual(1);
    if (hpa.minReplicas !== undefined) {
      expect(typeof hpa.minReplicas, `HPA ${hpa.name} minReplicas`).toBe("number");
      expect(Number.isInteger(hpa.minReplicas)).toBe(true);
      expect(hpa.minReplicas as number).toBeGreaterThanOrEqual(0);
      expect(hpa.minReplicas as number).toBeLessThanOrEqual(hpa.maxReplicas as number);
    }
    expect(
      deployments.has(hpa.targetName),
      `HPA ${hpa.name} targets missing Deployment ${hpa.targetName}`,
    ).toBe(true);
  }

  // Literal round-trip of user env vars (including {{ ... }} Go template traps) on every pool Deployment.
  for (const poolName of opts.pools) {
    const depName = sanitizeK8sName(`${opts.releaseName}-${poolName}-${opts.buildId}`);
    const dep = deployments.get(depName);
    expect(dep, `Expected pool Deployment ${depName}`).toBeDefined();
    const poolContainer = dep!.containers.find((c) => c.name === "pool-server");
    expect(poolContainer).toBeDefined();
    const envList = (poolContainer!.env as Array<{ name: string; value?: string }>) ?? [];
    const merged = { ...opts.topEnv, ...opts.poolEnvs[poolName] };
    for (const [k, v] of Object.entries(merged)) {
      if (typeof v !== "string") continue;
      const found = envList.find((e) => e.name === k);
      expect(found, `Pool ${poolName} missing env ${k}`).toBeDefined();
      expect(found!.value, `Pool ${poolName} env ${k} must round-trip literally`).toBe(v);
    }
    if (opts.deploymentId !== undefined && opts.deploymentId.length > 0) {
      const dpl = envList.find((e) => e.name === "NEXT_DEPLOYMENT_ID");
      expect(dpl?.value).toBe(opts.deploymentId);
    }
  }

  // Literal round-trip of top-level env vars on routing-service Deployment when rendered.
  if (opts.hasRoutingTier) {
    const rsName = sanitizeK8sName(`${opts.releaseName}-routing-service`);
    const rsDep = deployments.get(rsName);
    expect(rsDep, `Expected routing-service Deployment ${rsName}`).toBeDefined();
    const rsContainer = rsDep!.containers.find((c) => c.name === "routing-service");
    const envList = (rsContainer!.env as Array<{ name: string; value?: string }>) ?? [];
    for (const [k, v] of Object.entries(opts.topEnv)) {
      if (typeof v !== "string") continue;
      const found = envList.find((e) => e.name === k);
      expect(found, `routing-service missing env ${k}`).toBeDefined();
      expect(found!.value, `routing-service env ${k} must round-trip literally`).toBe(v);
    }
    if (opts.deploymentId !== undefined && opts.deploymentId.length > 0) {
      const dpl = envList.find((e) => e.name === "NEXT_DEPLOYMENT_ID");
      expect(dpl?.value).toBe(opts.deploymentId);
    }
  }
}

// --- Arbitraries -------------------------------------------------------------

const yamlTrapReleaseArb = fc.oneof(
  fc.constantFrom("on", "off", "yes", "no", "y", "n", "true", "false", "null"),
  fc.stringMatching(/^[a-z]([a-z0-9-]{0,20}[a-z0-9])?$/),
);

const yamlTrapPoolArb = fc
  .oneof(
    fc.constantFrom("on", "off", "yes", "no", "y", "n", "true", "false", "null", "0", "010", "123"),
    fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,14}[a-z0-9])?$/),
  )
  .filter((p) => p !== "routing-service" && p !== "origin");

const yamlTrapBuildIdArb = fc.oneof(
  fc.constantFrom(
    "on",
    "no",
    "true",
    "null",
    "010",
    "1.20",
    "1e5",
    "12345",
    "2026.07.25",
    "1.2.",
    "v1_0.0-rc.1",
  ),
  fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,24}$/),
);

const envNameArb = fc
  .oneof(
    fc.constantFrom("Y", "N", "ON", "OFF", "YES", "NO", "TRUE", "FALSE", "NULL", "E0", "E12"),
    fc.stringMatching(/^[A-Z_][A-Z0-9_]{0,14}$/),
  )
  .filter(
    (k) =>
      !RESERVED_ENV_NAMES.has(k) && k !== "NEXT_DEPLOYMENT_ID" && !k.startsWith("NEXT_PUBLIC_"),
  );

const envValueStringArb = fc.oneof(
  fc.constantFrom(
    "{{ .Values.activeBuildId }}",
    "{{ mul 7 6 }}",
    "{{- .Release.Name -}}",
    '{{ "{{" }}',
    "{{{{ .Values.build.id }}}}",
    "prefix {{ end }} suffix",
    '{{ include "nonexistent" . }}',
    "true",
    "false",
    "null",
    "yes",
    "no",
    "on",
    "off",
    "010",
    "1.20",
    "1e5",
    ".inf",
    ".nan",
    "~",
    'quote"and\\slash\nnewline\ttab',
    "line1\n  injected_key: true\nline3",
    "# not a comment: {{ .Chart.Name }}",
  ),
  fc.string({ maxLength: 32 }),
);

const envValueArb: fc.Arbitrary<EnvValue> = fc.oneof(
  envValueStringArb,
  fc.record({
    secret: fc.constantFrom("on", "no", "123", "app-secret"),
    key: fc.constantFrom("on", "true", "010", "{{ .Release.Name }}", "API_KEY"),
    optional: fc.boolean(),
  }),
  fc.record({
    configMap: fc.constantFrom("yes", "false", "app-cm"),
    key: fc.constantFrom("off", "null", "{{ mul 2 3 }}", "CFG_KEY"),
    optional: fc.boolean(),
  }),
);

const envRecordArb = fc
  .array(fc.tuple(envNameArb, envValueArb), { minLength: 1, maxLength: 5 })
  .map((entries) => Object.fromEntries(entries) as Record<string, EnvValue>);

const quantityCpuArb = fc.constantFrom("100m", "250m", "500m", "1", "1.5", "2");
const quantityMemArb = fc.constantFrom("128Mi", "256Mi", "512Mi", "1Gi", "2Gi", "512M");

const scalingArb = fc
  .tuple(
    fc.integer({ min: 0, max: 10 }),
    fc.integer({ min: 1, max: 20 }),
    fc.integer({ min: 1, max: 200 }),
  )
  .map(([a, b, targetCPU]) => ({
    min: Math.min(a, b),
    max: Math.max(1, a, b),
    targetCPU,
  }));

const hostsArb: fc.Arbitrary<HostConfig[]> = fc
  .uniqueArray(
    fc.constantFrom("app.example.com", "*.example.com", "on.example.org", "123.example.net"),
    { minLength: 1, maxLength: 2 },
  )
  .chain((names) =>
    fc.array(fc.boolean(), { minLength: names.length, maxLength: names.length }).map((tlsFlags) =>
      names.map((hostname, i) => ({
        hostname,
        tls: { enabled: tlsFlags[i]! },
      })),
    ),
  );

const pullSecretsArb = fc.array(
  fc.constantFrom("on", "no", "true", "123", "010", "docker-regcred", "ghcr.io-pull"),
  { maxLength: 3 },
);

function makeManifest(buildId: string, poolNames: string[], headerProbe: string): RoutingManifest {
  const assignments: Record<string, string> = { "/": poolNames[0]! };
  for (let i = 1; i < poolNames.length; i++) {
    assignments[`/p${i}`] = poolNames[i]!;
  }
  return {
    routeGraph: {
      beforeMiddleware: [
        {
          sourceRegex: "^/$",
          headers: { "x-template-probe": headerProbe },
        },
      ],
      beforeFiles: [],
      afterFiles: [],
      dynamicRoutes: [],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: false,
      rsc: {
        header: "rsc",
        varyHeader: "rsc",
        prefetchHeader: "next-router-prefetch",
        didPostponeHeader: "x-nextjs-postponed",
        contentTypeHeader: "text/x-component",
        suffix: ".rsc",
        prefetchSegmentHeader: "next-router-segment-prefetch",
        prefetchSegmentSuffix: ".segment.rsc",
        prefetchSegmentDirSuffix: ".segments",
        clientParamParsing: false,
        clientParamParsingOrigins: undefined,
        dynamicRSCPrerender: false,
      },
    },
    pathnames: Object.keys(assignments),
    i18n: null,
    buildId,
    builtAt: "2026-08-27T00:00:00.000Z",
    basePath: "",
    middleware: { filePath: "middleware.js" },
    poolAssignments: assignments,
    pprRoutes: {},
    nextVersion: "16.5.1",
  };
}

describe.skipIf(!HELM)(
  "End-to-end generateHelmChart -> real helm template -> YAML 1.1 fuzzing",
  () => {
    it.prop(
      [
        yamlTrapReleaseArb,
        fc.uniqueArray(yamlTrapPoolArb, { minLength: 1, maxLength: 2 }),
        yamlTrapBuildIdArb,
        envRecordArb,
        envRecordArb,
        hostsArb,
        scalingArb,
        scalingArb,
        quantityCpuArb,
        quantityMemArb,
        pullSecretsArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<"traced-assets" | "shared-image">("traced-assets", "shared-image"),
        fc.constantFrom<"none" | "job">("none", "job"),
        fc.option(fc.constantFrom("{{ mul 6 7 }}", "true", "010", "dpl-1"), { nil: undefined }),
      ],
      {
        numRuns: 25,
        examples: [
          [
            "on",
            ["no", "123"],
            "010",
            { ON: "{{ .Values.activeBuildId }}", NO: "true", QUOTED: 'a"b\nc\\d' },
            { TRUE: "{{ mul 7 6 }}", E0: "010" },
            [{ hostname: "app.example.com", tls: { enabled: true } }],
            { min: 0, max: 3, targetCPU: 80 },
            { min: 2, max: 5, targetCPU: 70 },
            "250m",
            "256Mi",
            ["on", "123"],
            true,
            true,
            true,
            "traced-assets",
            "none",
            "{{ mul 6 7 }}",
          ],
        ],
      },
    )(
      "generic Envoy Gateway profile: all manifests parse cleanly under YAML 1.1, preserve string types, match selectors, satisfy HPA bounds, and round-trip {{ }} env literally",
      (
        releaseName,
        poolNames,
        buildId,
        topEnv,
        poolEnv,
        hosts,
        poolScaling,
        rsScaling,
        cpu,
        memory,
        imagePullSecrets,
        retention,
        middleCache,
        compression,
        containerStrategy,
        cutoverMode,
        deploymentId,
      ) => {
        // Skip degenerate cross-pool/routing-service name collisions that adapter.ts rejects at build time.
        fc.pre(findEmittedNameCollision(releaseName, poolNames, [buildId]) === null);

        const headerProbe = "{{ mul 7 6 }}";
        const valkeyPassword = "{{ .Release.Name }}:true:010";
        const pools = new Map<string, PoolDefinition>(
          poolNames.map((name) => [
            name,
            {
              name,
              outputs: [],
              config: {
                routes: ["**"],
                scaling: poolScaling,
                resources: { cpu, memory, cpuLimit: cpu, memoryLimit: memory },
                env: poolEnv,
              },
            },
          ]),
        );
        const config: K8sAdapterConfig = {
          pools: Object.fromEntries([...pools.entries()].map(([k, v]) => [k, v.config])),
          env: topEnv,
          cache: { enabled: true, url: "rediss://10.0.0.1:6379", password: valkeyPassword },
          retention: { enabled: retention },
          middleCache: { enabled: middleCache },
          compression: { enabled: compression },
          containerStrategy,
          imagePullSecrets,
          routingService: {
            scaling: rsScaling,
            resources: { cpu, memory },
          },
          provider: {
            generic: {
              gateway: {
                className: "eg",
                hosts,
                tlsSecretName: "app-tls",
              },
            },
          },
        };

        const files = generateHelmChart({
          pools,
          buildId,
          nextVersion: "16.5.1",
          config,
          imageRegistry: "ghcr.io/example/app",
          routingManifest: makeManifest(buildId, poolNames, headerProbe),
          releaseName,
          internalSecret: "a".repeat(64),
          ...(deploymentId !== undefined ? { deploymentId } : {}),
        });

        const extraValues = [
          "global:",
          "  networkPolicy:",
          '    podCidrs: ["10.244.0.0/16"]',
          '    nodeCidrs: ["10.0.0.0/16"]',
          "    strict: true",
          "cutover:",
          `  mode: "${cutoverMode}"`,
          "admission:",
          "  reserveLifecycleServiceAccounts: true",
          "",
        ].join("\n");

        const docs = renderChartWithHelm(releaseName, files, extraValues);
        assertAllManifestInvariants(docs, {
          releaseName,
          pools: poolNames,
          buildId,
          topEnv,
          poolEnvs: Object.fromEntries(poolNames.map((p) => [p, poolEnv])),
          ...(deploymentId !== undefined ? { deploymentId } : {}),
          hasRoutingTier: true,
          routingManifestHeaderValue: headerProbe,
          valkeyPassword,
        });
      },
    );

    it.prop(
      [
        yamlTrapReleaseArb,
        yamlTrapPoolArb,
        yamlTrapBuildIdArb,
        envRecordArb,
        hostsArb,
        scalingArb,
        pullSecretsArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
      ],
      {
        numRuns: 20,
        examples: [
          [
            "no",
            "on",
            "2026.07.25",
            { Y: "{{ .Values.build.id }}", TRUE: "no" },
            [{ hostname: "app.example.com", tls: { enabled: true } }],
            { min: 1, max: 4, targetCPU: 75 },
            ["true"],
            true,
            true,
            false,
          ],
          [
            "e",
            "0",
            "b1",
            { X: "{{ .Values.activeBuildId }}" },
            [{ hostname: "app.example.com", tls: { enabled: false } }],
            { min: 0, max: 1, targetCPU: 80 },
            [],
            false,
            false,
            false,
          ],
        ],
      },
    )(
      "composed portable Ingress target: all rendered manifests parse cleanly under YAML 1.1 and satisfy every invariant",
      (
        releaseName,
        poolName,
        buildId,
        topEnv,
        hosts,
        poolScaling,
        imagePullSecrets,
        retention,
        middleCache,
        compression,
      ) => {
        fc.pre(findEmittedNameCollision(releaseName, [poolName], [buildId]) === null);

        const target = defineTarget({
          cluster: kubernetesCluster(),
          exposure: ingressExposure({
            className: "nginx",
            hosts,
            tlsSecretName: "app-tls",
            ingressSources: {
              cidrs: [],
              podSelectors: [
                {
                  namespace: "network",
                  labels: { "app.kubernetes.io/instance": "ingress-nginx" },
                },
              ],
            },
          }),
        });

        const pools = new Map<string, PoolDefinition>([
          [
            poolName,
            {
              name: poolName,
              outputs: [],
              config: { routes: ["**"], scaling: poolScaling },
            },
          ],
        ]);
        const config: K8sAdapterConfig = {
          pools: { [poolName]: pools.get(poolName)!.config },
          env: topEnv,
          retention: { enabled: retention },
          middleCache: { enabled: middleCache },
          compression: { enabled: compression },
          imagePullSecrets,
          target,
        };
        const compiledTarget = compileTarget(target, {
          releaseName,
          namespace: "default",
          buildId,
          imageRegistry: "ghcr.io/example/app",
          pools: [poolName],
          defaultPool: poolName,
          failurePolicy: "closed",
        });
        const files = generateHelmChart({
          pools,
          buildId,
          nextVersion: "16.5.1",
          config,
          imageRegistry: "ghcr.io/example/app",
          routingManifest: makeManifest(buildId, [poolName], "{{ .Release.Name }}"),
          releaseName,
          internalSecret: "b".repeat(64),
          compiledTarget,
        });

        const docs = renderChartWithHelm(releaseName, files, DEFAULT_NETPOL_VALUES);
        assertAllManifestInvariants(docs, {
          releaseName,
          pools: [poolName],
          buildId,
          topEnv,
          poolEnvs: {},
          hasRoutingTier: false,
          routingManifestHeaderValue: "{{ .Release.Name }}",
        });
      },
    );

    it.prop(
      [
        yamlTrapReleaseArb,
        yamlTrapPoolArb,
        yamlTrapBuildIdArb,
        envRecordArb,
        hostsArb,
        fc.boolean(),
      ],
      {
        numRuns: 15,
        examples: [
          [
            "yes",
            "off",
            "1.20",
            { ON: "{{ .Values.global.image.tag }}", OFF: "false" },
            [{ hostname: "app.example.com", tls: { enabled: true } }],
            true,
          ],
        ],
      },
    )(
      "GKE provider profile with extensionChainJson and CDN: all rendered manifests parse cleanly under YAML 1.1 and satisfy every invariant",
      (releaseName, poolName, buildId, topEnv, hosts, cdnEnabled) => {
        fc.pre(findEmittedNameCollision(releaseName, [poolName], [buildId]) === null);

        const extensionChainJson = JSON.stringify([
          {
            name: "nextjs-routing",
            matchCondition: { celExpression: "true" },
            extensions: [
              {
                name: "routing-service",
                authority: `${releaseName}-routing-service.default.svc.cluster.local`,
                service: "projects/demo-proj/global/backendServices/demo-routing-service",
                timeout: "5s",
                supportedEvents: ["REQUEST_HEADERS"],
                failOpen: false,
              },
            ],
          },
        ]);
        const pools = new Map<string, PoolDefinition>([
          [poolName, { name: poolName, outputs: [], config: { routes: ["**"] } }],
        ]);
        const config: K8sAdapterConfig = {
          pools: { [poolName]: { routes: ["**"] } },
          env: topEnv,
          provider: {
            gke: {
              gateway: {
                type: "gateway-api",
                className: "gke-l7-global-external-managed",
                hosts,
              },
              ...(cdnEnabled ? { cdn: { enabled: true, bucket: "" } } : {}),
            },
          },
        };
        const files = generateHelmChart({
          pools,
          buildId,
          nextVersion: "16.5.1",
          config,
          imageRegistry: "us-central1-docker.pkg.dev/demo-proj/apps",
          routingManifest: makeManifest(buildId, [poolName], "{{ mul 7 6 }}"),
          releaseName,
          internalSecret: "c".repeat(64),
          extensionChainJson,
          infrastructure: { projectId: "demo-proj", region: "us-central1" },
        });

        const docs = renderChartWithHelm(releaseName, files, DEFAULT_NETPOL_VALUES);
        assertAllManifestInvariants(docs, {
          releaseName,
          pools: [poolName],
          buildId,
          topEnv,
          poolEnvs: {},
          hasRoutingTier: true,
          routingManifestHeaderValue: "{{ mul 7 6 }}",
        });
      },
    );

    it.prop([fc.constantFrom("on", "no", "true", "010", "123")], {
      numRuns: 5,
      examples: [["on"]],
    })(
      "retention cleanup RoleBinding preserves string namespace under YAML 1.1 when Helm release namespace is a YAML 1.1 trap word",
      (trapNamespace) => {
        const releaseName = "myapp";
        const poolName = "default";
        const buildId = "b1";
        const pools = new Map<string, PoolDefinition>([
          [poolName, { name: poolName, outputs: [], config: { routes: ["**"] } }],
        ]);
        const config: K8sAdapterConfig = {
          pools: { [poolName]: { routes: ["**"] } },
          retention: { enabled: true },
          provider: {
            generic: {
              gateway: {
                className: "eg",
                hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
              },
            },
          },
        };
        const files = generateHelmChart({
          pools,
          buildId,
          nextVersion: "16.5.1",
          config,
          imageRegistry: "ghcr.io/example/app",
          routingManifest: makeManifest(buildId, [poolName], "ok"),
          releaseName,
          namespace: trapNamespace,
          internalSecret: "d".repeat(64),
        });
        const docs = renderChartWithHelm(releaseName, files, DEFAULT_NETPOL_VALUES, trapNamespace);
        assertAllManifestInvariants(docs, {
          releaseName,
          pools: [poolName],
          buildId,
          topEnv: {},
          poolEnvs: {},
          hasRoutingTier: true,
        });
      },
    );

    it.prop([fc.constantFrom("on", "off", "yes", "no", "true", "false", "null", "010", "123")], {
      numRuns: 9,
      examples: [["on"]],
    })(
      "NetworkPolicy ingress podSelector label keys remain strings under YAML 1.1 for YAML 1.1 trap keys",
      (trapLabelKey) => {
        const releaseName = "myapp";
        const poolName = "default";
        const buildId = "b1";
        const target = defineTarget({
          cluster: kubernetesCluster(),
          exposure: ingressExposure({
            className: "nginx",
            hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
            ingressSources: {
              cidrs: [],
              podSelectors: [
                {
                  namespace: "network",
                  labels: { [trapLabelKey]: "ingress-nginx" },
                },
              ],
            },
          }),
        });
        const pools = new Map<string, PoolDefinition>([
          [poolName, { name: poolName, outputs: [], config: { routes: ["**"] } }],
        ]);
        const config: K8sAdapterConfig = {
          pools: { [poolName]: { routes: ["**"] } },
          target,
        };
        const compiledTarget = compileTarget(target, {
          releaseName,
          namespace: "default",
          buildId,
          imageRegistry: "ghcr.io/example/app",
          pools: [poolName],
          defaultPool: poolName,
          failurePolicy: "closed",
        });
        const files = generateHelmChart({
          pools,
          buildId,
          nextVersion: "16.5.1",
          config,
          imageRegistry: "ghcr.io/example/app",
          routingManifest: makeManifest(buildId, [poolName], "ok"),
          releaseName,
          internalSecret: "e".repeat(64),
          compiledTarget,
        });
        const docs = renderChartWithHelm(releaseName, files, DEFAULT_NETPOL_VALUES);
        assertAllManifestInvariants(docs, {
          releaseName,
          pools: [poolName],
          buildId,
          topEnv: {},
          poolEnvs: {},
          hasRoutingTier: false,
        });
        const netpols = docs.filter((d) => d.kind === "NetworkPolicy");
        expect(netpols.length).toBeGreaterThan(0);
        for (const np of netpols) {
          const ingress =
            ((np.spec as Record<string, unknown>).ingress as Array<Record<string, unknown>>) ?? [];
          const hasTrapKey = ingress.some((rule) =>
            ((rule.from as Array<Record<string, unknown>>) ?? []).some((peer) => {
              const labels = (peer.podSelector as Record<string, unknown> | undefined)
                ?.matchLabels as Record<string, unknown> | undefined;
              return labels !== undefined && Object.hasOwn(labels, trapLabelKey);
            }),
          );
          expect(
            hasTrapKey,
            `NetworkPolicy(${String((np.metadata as Record<string, unknown>)?.name)}) lost YAML 1.1 trap podSelector key ${JSON.stringify(trapLabelKey)}`,
          ).toBe(true);
        }
      },
    );
  },
);
