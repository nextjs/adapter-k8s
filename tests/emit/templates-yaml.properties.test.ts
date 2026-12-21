import { fc, it } from "@fast-check/vitest";
import { expect } from "vitest";
import { parseAllDocuments } from "yaml";
import { validateScaling as validateBuildPolicyScaling } from "../../src/cli/build-policy.js";
import { validateConfig } from "../../src/config.js";
import { renderChartYaml } from "../../src/emit/templates/chart-yaml.js";
import { renderClientTrafficPolicy } from "../../src/emit/templates/client-traffic-policy.js";
import { renderCompositionPlanConfigMap } from "../../src/emit/templates/composition-plan-configmap.js";
import { renderConfigMap } from "../../src/emit/templates/configmap.js";
import { renderDeployServiceAccount } from "../../src/emit/templates/deploy-service-account.js";
import { renderEnvoyExtensionPolicy } from "../../src/emit/templates/envoy-extension-policy.js";
import { renderGateway, renderHTTPRoute } from "../../src/emit/templates/gateway.js";
import { renderGenericGateway } from "../../src/emit/templates/generic-gateway.js";
import { renderInternalSecret } from "../../src/emit/templates/internal-secret.js";
import { renderRetentionInventory } from "../../src/emit/templates/retention.js";
import { renderRouteExtConfigMapWithDigest } from "../../src/emit/templates/route-ext-configmap.js";
import { renderRoutingManifestConfigMap } from "../../src/emit/templates/routing-manifest-configmap.js";
import { renderRoutingServiceHPA } from "../../src/emit/templates/routing-service-hpa.js";
import { renderRoutingServiceService } from "../../src/emit/templates/routing-service-service.js";
import { renderUserEnvBlocks } from "../../src/emit/templates/utils.js";
import { renderValkeySecret } from "../../src/emit/templates/valkey-secret.js";
import { renderValuesYaml } from "../../src/emit/templates/values-yaml.js";
import {
  compileTarget,
  defineTarget,
  kubernetesCluster,
  manualExposure,
} from "../../src/target/index.js";
import type { K8sAdapterConfig, PoolDefinition, RoutingManifest } from "../../src/types.js";

// YAML 1.1 traps (sigs.k8s.io/yaml uses go-yaml v2, which is YAML 1.1):
// bare booleans, nulls, octals, sexagesimals, floats.
const yamlTrapRelease = fc.oneof(
  fc.constantFrom("on", "off", "yes", "no", "y", "n", "true", "false", "null"),
  fc.stringMatching(/^[a-z]([a-z0-9-]{0,20}[a-z0-9])?$/),
);
const yamlTrapPool = fc
  .oneof(
    fc.constantFrom("on", "off", "yes", "no", "y", "n", "true", "false", "null", "0", "010", "123"),
    fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,16}[a-z0-9])?$/),
  )
  .filter((p) => p !== "routing-service" && p !== "origin");
const yamlTrapBuildId = fc.oneof(
  fc.constantFrom("on", "no", "true", "null", "010", "1.20", "1e5", "12345"),
  fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,24}$/),
);

function parseYaml11Docs(source: string): Record<string, unknown>[] {
  const docs = parseAllDocuments(source, { version: "1.1" });
  for (const doc of docs) {
    expect(doc.errors, `YAML 1.1 parse errors in:\n${source}`).toEqual([]);
  }
  return docs.map((d) => d.toJS() as Record<string, unknown>).filter(Boolean);
}

function assertStringValuesInMap(obj: unknown, where: string): void {
  if (!obj || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    expect(typeof v, `${where}.${k} must parse as YAML 1.1 string, got ${typeof v}`).toBe("string");
  }
}

it.prop([
  yamlTrapRelease,
  yamlTrapPool,
  yamlTrapBuildId,
  fc.stringMatching(/^[a-z][a-z0-9-]{4,14}[a-z0-9]$/),
])(
  "emitted Kubernetes manifests parse cleanly under YAML 1.1 and preserve string types for all names, labels, annotations, and match values",
  (releaseName, poolName, buildId, projectId) => {
    const hosts = [{ hostname: "app.example.com", tls: { enabled: true } }];
    const poolDef: PoolDefinition = {
      name: poolName,
      outputs: [],
      config: { routes: ["**"] },
    };
    const pools = new Map([[poolName, poolDef]]);
    const manifest: RoutingManifest = {
      buildId,
      basePath: "",
      distDir: ".next",
      i18n: null,
      builtAt: "2026-01-01T00:00:00.000Z",
      middleware: null,
      nextVersion: "16.3.8",
      pathnames: ["/"],
      poolAssignments: { "/": poolName, "/api": poolName },
      pprRoutes: {},
      routeGraph: {
        beforeMiddleware: [],
        beforeFiles: [],
        afterFiles: [],
        dynamicRoutes: [],
        onMatch: [],
        fallback: [],
        shouldNormalizeNextData: false,
        rsc: {
          header: "rsc",
          didPostponeHeader: "x-nextjs-postponed",
          contentTypeHeader: "text/x-component",
          varyHeader: "rsc, next-router-state-tree, next-router-prefetch",
          prefetchHeader: "next-router-prefetch",
          suffix: ".rsc",
          prefetchSegmentHeader: "next-router-segment-prefetch",
          prefetchSegmentSuffix: ".segment.rsc",
          prefetchSegmentDirSuffix: ".segments",
          clientParamParsing: false,
          clientParamParsingOrigins: undefined,
          dynamicRSCPrerender: false,
        },
      },
    };
    const { plan } = compileTarget(
      defineTarget({
        cluster: kubernetesCluster(),
        exposure: manualExposure({
          hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
        }),
      }),
      {
        releaseName,
        namespace: "default",
        buildId,
        imageRegistry: "ghcr.io/example/app",
        pools: [poolName],
        defaultPool: poolName,
        failurePolicy: "closed",
      },
    );

    // Templates without Go-template control blocks parse directly as YAML 1.1.
    const templates: Array<[string, string]> = [
      ["Chart.yaml", renderChartYaml({ name: releaseName, version: "0.1.0" })],
      ["Gateway", renderGateway({ releaseName, hosts })],
      ["HTTPRoute", renderHTTPRoute({ releaseName, hosts, pools, routingManifest: manifest })],
      ["GenericGateway", renderGenericGateway({ releaseName, gatewayClassName: "eg", hosts })],
      [
        "EnvoyExtensionPolicy",
        renderEnvoyExtensionPolicy({ releaseName, routeName: `${releaseName}-routes` }),
      ],
      ["ClientTrafficPolicy", renderClientTrafficPolicy({ releaseName })],
      [
        "ConfigMap",
        renderConfigMap({
          name: "cfg",
          releaseName,
          labels: { [poolName]: poolName },
          annotations: { [poolName]: buildId },
          data: { [poolName]: "{}" },
        }),
      ],
      [
        "RoutingManifestCM",
        renderRoutingManifestConfigMap({
          releaseName,
          routingManifestJson: JSON.stringify(manifest),
        }),
      ],
      ["DeploySA", renderDeployServiceAccount({ releaseName, projectId })],
      ["RoutingServiceHPA", renderRoutingServiceHPA({ releaseName })],
      ["RoutingServiceSvc", renderRoutingServiceService({ releaseName })],
      [
        "RouteExtConfigMap",
        renderRouteExtConfigMapWithDigest({
          releaseName,
          extensionChainJson: JSON.stringify([
            {
              name: "nextjs-routing",
              matchCondition: { celExpression: "true" },
              extensions: [
                {
                  name: "routing-service",
                  service: `projects/${projectId}/regions/us-central1/backendServices/bs`,
                  failOpen: false,
                  timeout: "1s",
                  supportedEvents: ["REQUEST_HEADERS"],
                },
              ],
            },
          ]),
        }).yaml,
      ],
      [
        "ValkeySecret",
        renderValkeySecret({ releaseName, url: "rediss://10.0.0.1:6379", password: "on" }),
      ],
      [
        "values.yaml",
        renderValuesYaml({
          buildId,
          nextVersion: "16.3.8",
          pools,
          defaultPool: poolName,
          imageRegistry: "registry.example.com/app",
          config: {
            pools: { [poolName]: { routes: ["**"] } },
            defaultPool: poolName,
          },
        }),
      ],
    ];

    // Strip Helm conditional lines for keep-at-birth templates to inspect their YAML 1.1 structure.
    const stripHelmIf = (raw: string) =>
      raw
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("{{- "))
        .join("\n");
    templates.push(
      [
        "InternalSecret",
        stripHelmIf(renderInternalSecret({ releaseName, buildId, secret: "true" })),
      ],
      ["CompositionPlanCM", stripHelmIf(renderCompositionPlanConfigMap(plan))],
      [
        "RetentionInventory",
        stripHelmIf(
          renderRetentionInventory(
            releaseName,
            {
              buildId,
              deploymentId: "d1",
              defaultPool: poolName,
              pools: [poolName],
              gracePeriodSeconds: 60,
              assets: [],
              actions: [],
            },
            "secret",
          ),
        ),
      ],
    );

    for (const [label, rendered] of templates) {
      const docs = parseYaml11Docs(rendered);
      expect(docs.length, label).toBeGreaterThan(0);
      for (const doc of docs) {
        const meta = doc.metadata as Record<string, unknown> | undefined;
        if (meta) {
          if (meta.name !== undefined) {
            expect(typeof meta.name, `${label} metadata.name`).toBe("string");
          }
          assertStringValuesInMap(meta.labels, `${label}.metadata.labels`);
          assertStringValuesInMap(meta.annotations, `${label}.metadata.annotations`);
        }
        if (doc.kind === "HTTPRoute") {
          const rules =
            ((doc.spec as Record<string, unknown>)?.rules as Array<Record<string, unknown>>) ?? [];
          for (const rule of rules) {
            const matches = (rule.matches as Array<Record<string, unknown>>) ?? [];
            for (const match of matches) {
              const headers = (match.headers as Array<Record<string, unknown>>) ?? [];
              for (const header of headers) {
                expect(typeof header.value, `${label} HTTPRoute header match value`).toBe("string");
              }
            }
          }
        }
        if (label === "ConfigMap") {
          expect(Object.keys((meta?.labels as Record<string, unknown>) ?? {})).toEqual([poolName]);
          expect(Object.keys((meta?.annotations as Record<string, unknown>) ?? {})).toEqual([
            poolName,
          ]);
          expect(Object.keys((doc.data as Record<string, unknown>) ?? {})).toEqual([poolName]);
        }
        if (doc.kind === "Chart" || label === "Chart.yaml") {
          expect(typeof doc.name, "Chart.yaml name").toBe("string");
        }
      }
    }
  },
);

it.prop([
  fc.oneof(
    fc.constantFrom("Y", "N", "ON", "OFF", "YES", "NO", "TRUE", "FALSE", "NULL", "E0", "E12"),
    fc.stringMatching(/^[A-Z][A-Z0-9_]{0,16}$/).filter((k) => !k.startsWith("NEXT_PUBLIC_")),
  ),
  fc.oneof(
    fc.constantFrom("true", "false", "null", "on", "no", "1.20", "010", 'a"b', "a\nb", "a\\b"),
    fc.string({ maxLength: 32 }).filter((s) => !s.includes("{{")),
  ),
])(
  "renderUserEnvBlocks emits YAML 1.1 strings that round-trip back to the exact original env value",
  (name, value) => {
    // Skip reserved names.
    let rendered: { userEnv: string };
    try {
      rendered = renderUserEnvBlocks({ [name]: value }, undefined);
    } catch {
      return;
    }
    const yamlDoc = `spec:\n  containers:\n    - env:${rendered.userEnv}\n`;
    const [parsed] = parseYaml11Docs(yamlDoc);
    const envList = (
      ((parsed as Record<string, unknown>).spec as Record<string, unknown>).containers as Array<
        Record<string, unknown>
      >
    )[0]!.env as Array<{ name: string; value: unknown }>;
    expect(envList).toEqual([{ name, value }]);
    expect(typeof envList[0]!.value).toBe("string");
  },
);

it.prop(
  [
    fc.option(fc.integer({ min: 0, max: 20 }), { nil: undefined }),
    fc.option(fc.integer({ min: 0, max: 20 }), { nil: undefined }),
    fc.option(fc.integer({ min: 1, max: 200 }), { nil: undefined }),
  ],
  {
    examples: [
      [0, 0, 80],
      [5, undefined, 80],
      [undefined, 0, 80],
      [15, undefined, 70],
      [undefined, 1, 70],
    ],
  },
)(
  "any scaling accepted by validateConfig also succeeds in renderValuesYaml, renderRoutingServiceHPA, and cli build-policy validateScaling",
  (min, max, targetCPU) => {
    const scaling = {
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(targetCPU !== undefined ? { targetCPU } : {}),
    };
    const config: K8sAdapterConfig = {
      pools: {
        ssr: {
          routes: ["**"],
          scaling: scaling as { min: number; max: number; targetCPU: number },
        },
      },
      routingService: { scaling },
      provider: {
        gke: {
          gateway: {
            type: "gateway-api",
            className: "gke-l7-global-external-managed",
            hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
          },
        },
      },
    };

    let accepted = false;
    try {
      validateConfig(config, "my-app");
      accepted = true;
    } catch {
      accepted = false;
    }

    if (!accepted) return;

    // Downstream renderers and build-policy validator must NEVER reject a validated config.
    const valuesText = renderValuesYaml({
      pools: new Map([["ssr", { name: "ssr", outputs: [], config: config.pools.ssr! }]]),
      buildId: "v1",
      nextVersion: "16.5.1",
      config,
      imageRegistry: "ghcr.io/example/app",
    });
    const values = JSON.parse(valuesText.slice(valuesText.indexOf("{")));
    expect(() =>
      validateBuildPolicyScaling({ ssr: values.pools.ssr.replicas }, ["ssr"]),
    ).not.toThrow();

    expect(() =>
      renderRoutingServiceHPA({
        releaseName: "my-app",
        ...(min !== undefined ? { minReplicas: min } : {}),
        ...(max !== undefined ? { maxReplicas: max } : {}),
        ...(targetCPU !== undefined ? { targetCPU } : {}),
      }),
    ).not.toThrow();
  },
);

it.prop([fc.constantFrom("constructor", "toString", "valueOf", "hasOwnProperty", "missing")], {
  examples: [["constructor"]],
})("validateConfig rejects defaultPool names that are not own keys of config.pools", (badPool) => {
  const config: K8sAdapterConfig = {
    pools: { ssr: { routes: ["**"] } },
    defaultPool: badPool,
    provider: {
      gke: {
        gateway: {
          type: "gateway-api",
          className: "gke-l7-global-external-managed",
          hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
        },
      },
    },
  };
  expect(() => validateConfig(config, "my-app")).toThrow();
});
