import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
// The cross-cutting half of the review: AGENTS.md says "Validate at the point of
// consumption … even if it was validated upstream", and the convention was applied in only
// 5 of 15 template modules. These are defence-in-depth assertions — one per module that had
// NO guard at all — so the convention cannot silently regress module by module.
import { renderChartYaml } from "../../../src/emit/templates/chart-yaml.js";
import { renderClientTrafficPolicy } from "../../../src/emit/templates/client-traffic-policy.js";
import { renderConfigMap } from "../../../src/emit/templates/configmap.js";
import { renderDeployServiceAccount } from "../../../src/emit/templates/deploy-service-account.js";
import { renderDeployment } from "../../../src/emit/templates/deployment.js";
import { renderEnvoyExtensionPolicy } from "../../../src/emit/templates/envoy-extension-policy.js";
import { renderExternalSecrets } from "../../../src/emit/templates/external-secret.js";
import { renderGenericGateway } from "../../../src/emit/templates/generic-gateway.js";
import { renderHPA } from "../../../src/emit/templates/hpa.js";
import { renderRetentionCleanup } from "../../../src/emit/templates/retention-cleanup.js";
import { renderRetentionInventory } from "../../../src/emit/templates/retention.js";
import { renderRouteExtConfigMapWithDigest } from "../../../src/emit/templates/route-ext-configmap.js";
import { renderRouteExtUpdateJob } from "../../../src/emit/templates/route-ext-update-job.js";
import { renderRoutingServiceDeployment } from "../../../src/emit/templates/routing-service-deployment.js";
import { renderRoutingServiceService } from "../../../src/emit/templates/routing-service-service.js";
import { renderRoutingServiceHPA } from "../../../src/emit/templates/routing-service-hpa.js";
import { renderRoutingManifestConfigMap } from "../../../src/emit/templates/routing-manifest-configmap.js";
import { renderValkeyEnv, renderValkeySecret } from "../../../src/emit/templates/valkey-secret.js";
import {
  assertSafeBuildId,
  assertSafeCidr,
  assertSafePoolName,
  assertSafeRegion,
  assertSafeReleaseName,
  routingServiceResourceNames,
} from "../../../src/emit/templates/utils.js";
import { assertSecretChartFilesComplete } from "../../../src/emit/helm.js";
import {
  generateDockerfile,
  generateLayeredPoolDockerfile,
  generatePoolDockerfile,
  generateRoutingServiceDockerfile,
} from "../../../src/emit/dockerfiles.js";

describe("chart-yaml.ts", () => {
  it("validates the release name and the chart version (both bare YAML scalars)", () => {
    expect(() => renderChartYaml({ name: "my-app", version: "0.1.0-b1" })).not.toThrow();
    expect(() => renderChartYaml({ name: 'x"\nfoo: bar', version: "0.1.0" })).toThrow(
      /Invalid releaseName/,
    );
    expect(() => renderChartYaml({ name: "my-app", version: "not-semver" })).toThrow(
      /Invalid chart version/,
    );
    expect(() => renderChartYaml({ name: "my-app", version: '0.1.0"\nfoo: bar' })).toThrow(
      /Invalid chart version/,
    );
  });
});

describe("configmap.ts", () => {
  it("validates the release name and every data key", () => {
    expect(() =>
      renderConfigMap({ name: "cfg", releaseName: "BAD", data: { "a.json": "{}" } }),
    ).toThrow(/Invalid releaseName/);
    expect(() =>
      renderConfigMap({ name: "cfg", releaseName: "my-app", data: { "a b": "{}" } }),
    ).toThrow(/Invalid ConfigMap data key/);
  });

  it("routes the composed name through sanitizeK8sName", () => {
    const yaml = renderConfigMap({ name: "cfg", releaseName: "my-app", data: { k: "v" } });
    expect(yaml).toContain("name: my-app-cfg");
  });

  it("keeps the routing-manifest ConfigMap name byte-identical to routingManifestConfigMapName", () => {
    // rollback patches the routing Deployment's volume to this exact name.
    const yaml = renderRoutingManifestConfigMap({
      releaseName: "my-app",
      routingManifestJson: "{}",
    });
    expect(yaml).toContain("name: my-app-routing-manifest");
  });
});

describe("deploy-service-account.ts", () => {
  it("validates releaseName AND projectId (the Workload Identity binding target)", () => {
    expect(() =>
      renderDeployServiceAccount({ releaseName: "my-app", projectId: "my-project" }),
    ).not.toThrow();
    expect(() =>
      renderDeployServiceAccount({ releaseName: "my-app", projectId: 'p"\nfoo: bar' }),
    ).toThrow(/Invalid projectId/);
    expect(() =>
      renderDeployServiceAccount({ releaseName: "-bad-", projectId: "my-project" }),
    ).toThrow(/Invalid releaseName/);
  });
});

describe("hpa.ts", () => {
  it("validates releaseName, poolName and buildId", () => {
    expect(() =>
      renderHPA({ poolName: "ssr", buildId: "b1", releaseName: "my-app" }),
    ).not.toThrow();
    expect(() => renderHPA({ poolName: "ssr", buildId: "b1", releaseName: "BAD" })).toThrow(
      /Invalid releaseName/,
    );
    expect(() => renderHPA({ poolName: "on-", buildId: "b1", releaseName: "my-app" })).toThrow(
      /Invalid pool name/,
    );
    expect(() => renderHPA({ poolName: "ssr", buildId: 'a"x', releaseName: "my-app" })).toThrow(
      /Invalid buildId/,
    );
  });

  it("labels each autoscaler with its adapter ownership, release, pool, build, and manager", () => {
    const yaml = renderHPA({ poolName: "ssr", buildId: "123-build", releaseName: "my-app" });
    expect(yaml).toContain('adapter-k8s.dev/release: "my-app"');
    expect(yaml).toContain('app.kubernetes.io/name: "my-app"');
    expect(yaml).toContain('app.kubernetes.io/component: "ssr"');
    expect(yaml).toContain('app.kubernetes.io/version: "b-123-build"');
    expect(yaml).toContain("app.kubernetes.io/managed-by: Helm");
  });
});

describe("routing-service-service.ts", () => {
  it("validates releaseName (it lands in a JSON-in-YAML NEG annotation)", () => {
    expect(() => renderRoutingServiceService({ releaseName: "my-app" })).not.toThrow();
    expect(() => renderRoutingServiceService({ releaseName: 'x"}}\nfoo: bar' })).toThrow(
      /Invalid releaseName/,
    );
  });
});

describe("routing-service-hpa.ts", () => {
  it("N60: validates the three bare-scalar scaling numbers", () => {
    expect(() => renderRoutingServiceHPA({ releaseName: "my-app" })).not.toThrow();
    expect(() =>
      renderRoutingServiceHPA({
        releaseName: "my-app",
        minReplicas: "2\n  INJECTED: yes" as unknown as number,
      }),
    ).toThrow(/routingService\.scaling\.min/);
    expect(() => renderRoutingServiceHPA({ releaseName: "my-app", targetCPU: 0 })).toThrow(
      /routingService\.scaling\.targetCPU/,
    );
    expect(() => renderRoutingServiceHPA({ releaseName: "my-app", maxReplicas: 2.5 })).toThrow(
      /routingService\.scaling\.max/,
    );
  });

  it("rejects min > max (the API server would reject the HPA)", () => {
    expect(() =>
      renderRoutingServiceHPA({ releaseName: "my-app", minReplicas: 5, maxReplicas: 2 }),
    ).toThrow(/greater than/);
  });

  it("validates releaseName", () => {
    expect(() => renderRoutingServiceHPA({ releaseName: "Bad" })).toThrow(/Invalid releaseName/);
  });
});

function hasHelm(): boolean {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("Wave 4a: consumption-point validators, YAML 1.1 boolean quoting, and Helm round-trip", () => {
  it("guards non-string inputs, leading-digit releaseNames, leading-zero CIDRs, and invalid regions", () => {
    expect(() => assertSafeReleaseName(123 as unknown as string)).toThrow(/Invalid releaseName/);
    expect(() => assertSafeReleaseName("1app")).toThrow(/Invalid releaseName/);
    expect(() => assertSafePoolName(null as unknown as string)).toThrow(/Invalid pool name/);
    expect(() => assertSafeBuildId(undefined as unknown as string)).toThrow(/Invalid buildId/);
    expect(() => assertSafeRegion("-us-central1")).toThrow(/Invalid region/);
    expect(() => assertSafeRegion("us-central1-")).toThrow(/Invalid region/);
    expect(() => assertSafeCidr("10.0.0.0/08")).toThrow(/Invalid CIDR/);
    expect(() => assertSafeCidr("10.0.0.0/00")).toThrow(/Invalid CIDR/);
    expect(() => assertSafeCidr("10.0.0.0/8")).not.toThrow();
    expect(() => assertSafeCidr("0.0.0.0/0")).not.toThrow();
  });

  it("validates Dockerfile buildId/poolName, EnvoyExtensionPolicy, Valkey, and deployment architecture", () => {
    expect(() =>
      generateDockerfile({ containerStrategy: "shared-image", buildId: "bad\nRUN pwn" }),
    ).toThrow(/Invalid buildId/);
    expect(() => generatePoolDockerfile({ poolName: "bad\nRUN", buildId: "b1" })).toThrow(
      /Invalid pool name/,
    );
    expect(() => generateLayeredPoolDockerfile({ poolName: "ssr", buildId: "bad\nRUN" })).toThrow(
      /Invalid buildId/,
    );
    expect(() => generateRoutingServiceDockerfile({ buildId: "bad\nRUN" })).toThrow(
      /Invalid buildId/,
    );
    expect(() =>
      renderEnvoyExtensionPolicy({ releaseName: "my-app", routeName: "bad\nroute" }),
    ).toThrow(/Invalid routeName/);
    expect(() => renderValkeyEnv("BAD", "  ")).toThrow(/Invalid releaseName/);
    expect(() => renderValkeySecret({ releaseName: "my-app", url: "" })).toThrow(
      /Invalid Valkey url/,
    );
    expect(() =>
      renderDeployment({
        poolName: "ssr",
        buildId: "b1",
        releaseName: "my-app",
        nodeArchitecture: "sparc" as unknown as "amd64",
      }),
    ).toThrow(/Invalid nodeArchitecture/);
    expect(() =>
      renderRoutingServiceDeployment({
        buildId: "b1",
        releaseName: "my-app",
        imageRegistry: "gcr.io/p/r",
        transport: "udp" as unknown as "tls",
      }),
    ).toThrow(/Invalid routingService transport/);
  });

  it("quotes YAML 1.1 boolean-shaped scalars (on/no) across templates", () => {
    for (const word of ["on", "no"] as const) {
      expect(renderChartYaml({ name: word, version: "0.1.0" })).toContain(`name: "${word}"`);
      expect(renderClientTrafficPolicy({ releaseName: word })).toContain(
        `app.kubernetes.io/instance: "${word}"`,
      );
      expect(
        renderRetentionCleanup({
          releaseName: word,
          buildId: "b1",
          poolName: "ssr",
          nodeArchitecture: "amd64",
        }),
      ).toContain(`app.kubernetes.io/name: "${word}"`);
      expect(
        renderRetentionInventory(
          word,
          {
            buildId: "b1",
            deploymentId: "d1",
            defaultPool: "ssr",
            pools: ["ssr"],
            gracePeriodSeconds: 60,
            assets: [],
            actions: [],
          },
          "secret",
        ),
      ).toContain(`app.kubernetes.io/name: "${word}"`);
      expect(
        renderGenericGateway({
          releaseName: word,
          gatewayClassName: word,
          hosts: [{ hostname: "example.com", tls: { enabled: true } }],
          tlsSecretName: word,
        }),
      ).toContain(`gatewayClassName: "${word}"`);
      expect(
        renderExternalSecrets({ releaseName: word, buildId: "b1", includeValkey: false }),
      ).toContain("name: {{ .Values.externalSecrets.storeName | quote }}");
    }
  });

  it("unifies routing-service resource names through routingServiceResourceNames", () => {
    const names = routingServiceResourceNames("my-app");
    expect(names).toEqual({
      deployment: "my-app-routing-service",
      service: "my-app-routing-service",
      hpa: "my-app-routing-service-hpa",
      pdb: "my-app-routing-service-pdb",
      networkPolicy: "my-app-routing-service",
      envoyExtensionPolicy: "my-app-routing-extproc",
    });
  });

  it("detects quoted kind: Secret in assertSecretChartFilesComplete", () => {
    expect(() =>
      assertSecretChartFilesComplete({
        "templates/rogue.yaml": 'apiVersion: v1\nkind: "Secret"\nmetadata:\n  name: x\n',
      }),
    ).toThrow(/SECRET_CHART_FILES/);
  });

  it.skipIf(!hasHelm())(
    "helm template round-trip: mounted route-extension.yaml SHA-256 matches Job EXPECT_DIGEST even with {{ }} in CEL",
    () => {
      const chainJson = JSON.stringify(
        [
          {
            name: "nextjs-routing",
            matchCondition: { celExpression: "request.path != '/{{ mul 6 7 }}'" },
            extensions: [
              {
                name: "routing-service",
                authority: "my-app-routing-service.default.svc.cluster.local",
                service: "projects/p-123456/global/backendServices/my-app-routing-service",
                timeout: "5s",
                supportedEvents: ["REQUEST_HEADERS"],
                failOpen: false,
              },
            ],
          },
        ],
        null,
        2,
      );
      const { yaml: cmYaml, digest } = renderRouteExtConfigMapWithDigest({
        releaseName: "my-app",
        extensionChainJson: chainJson,
      });
      const jobYaml = renderRouteExtUpdateJob({
        releaseName: "my-app",
        projectId: "p-123456",
        buildId: "b1",
        documentDigest: digest,
      });

      const dir = mkdtempSync(path.join(tmpdir(), "route-ext-helm-"));
      try {
        mkdirSync(path.join(dir, "templates"));
        writeFileSync(
          path.join(dir, "Chart.yaml"),
          renderChartYaml({ name: "my-app", version: "0.1.0" }),
        );
        writeFileSync(path.join(dir, "values.yaml"), 'global:\n  targetArchitecture: "amd64"\n');
        writeFileSync(path.join(dir, "templates", "cm.yaml"), cmYaml);
        writeFileSync(path.join(dir, "templates", "job.yaml"), jobYaml);
        const rendered = execFileSync("helm", ["template", "my-app", dir], { encoding: "utf8" });
        // Extract the rendered `route-extension.yaml` block scalar verbatim and hash it.
        const match = /route-extension\.yaml: \|\n([\s\S]*?)\n  extension-chains\.json: \|/.exec(
          rendered,
        );
        expect(match).not.toBeNull();
        const mounted =
          match![1]!
            .split("\n")
            .map((line) => line.replace(/^    /, ""))
            .join("\n") + "\n";
        expect(mounted).toContain("{{ mul 6 7 }}");
        const renderedSha = createHash("sha256").update(mounted, "utf8").digest("hex");
        expect(renderedSha).toBe(digest);
        expect(rendered).toContain(`EXPECT_DIGEST="${renderedSha}"`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
