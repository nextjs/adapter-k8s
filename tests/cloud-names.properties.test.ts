import { fc, it } from "@fast-check/vitest";
import { expect } from "vitest";
import { generateInfrastructureJson } from "../src/cli/scaffold.js";
import { gkeCluster } from "../src/target/components.js";
import { buildInitGcloudCommands, deployExtRoleId } from "../src/cli/init.js";
import { cacheInstanceName } from "../src/cli/provision-cache.js";
import {
  assertSafeGcpResourceName,
  assertSafeGkeClusterName,
  defaultGkeClusterName,
  gcpCertMapEntryName,
  gcpDnsAuthorizationName,
  gcpServiceAccountId,
} from "../src/emit/templates/utils.js";

const release = fc.stringMatching(/^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/);
it.prop([fc.integer({ min: 41, max: 65 })])(
  "cluster and role derivation both reject releases above the shared limit",
  (length) => {
    const name = "a".repeat(length);
    expect(() => defaultGkeClusterName(name)).toThrow(/Invalid releaseName/);
    expect(() => deployExtRoleId(name)).toThrow(/Invalid releaseName/);
  },
);

const domain = fc
  .array(fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/), {
    minLength: 1,
    maxLength: 3,
  })
  .map((labels) => labels.join(".") + ".org");

it.prop([release, domain])(
  "preserves wildcard DNS sharing but separates certificate entries",
  (app, host) => {
    const wildcard = "*." + host;
    const auth = gcpDnsAuthorizationName(app, host);
    expect(gcpDnsAuthorizationName(app, wildcard)).toBe(auth);
    const entries = [host, wildcard, "wildcard." + host].map((h) => gcpCertMapEntryName(app, h));
    expect(new Set(entries).size).toBe(3);
    for (const name of [auth, ...entries]) assertSafeGcpResourceName(name);
  },
);

it.prop([fc.stringMatching(/^[a-z]{1,6}$/)])(
  "a literal domain cannot reuse a wildcard entry's hash suffix",
  (label) => {
    const wildcard = gcpCertMapEntryName("app", "*." + label + ".org");
    const literal = "wildcard." + label + ".org." + wildcard.slice(-8);
    expect(gcpCertMapEntryName("app", literal)).not.toBe(wildcard);
  },
);

it("init creates distinct resources and passes the same authorization names to certificate creation", () => {
  const commands = buildInitGcloudCommands({
    projectId: "my-project",
    region: "us-central1",
    bucket: "my-bucket",
    releaseName: "app",
    hosts: ["a.b.org", "a-b.org", "*.a-b.org"],
  })
    .filter((cmd) => cmd.args[0] === "certificate-manager")
    .map((cmd) => cmd.args);
  const auths = commands.filter((args) => args[1] === "dns-authorizations").map((args) => args[3]);
  expect(auths).toEqual([
    gcpDnsAuthorizationName("app", "a.b.org"),
    gcpDnsAuthorizationName("app", "a-b.org"),
  ]);
  expect(new Set(auths).size).toBe(2);
  const cert = commands.find((args) => args[1] === "certificates")!;
  expect(cert[cert.indexOf("--dns-authorizations") + 1]).toBe(auths.join(","));
  const entries = commands.filter((args) => args[2] === "entries").map((args) => args[4]);
  expect(entries).toContain(gcpCertMapEntryName("app", "a.b.org"));
  expect(new Set(entries).size).toBe(3);
});

it.prop([release])(
  "GCP service accounts stay valid across padding and truncation boundaries",
  (app) => {
    for (const role of ["cli", "deploy"] as const) {
      const id = gcpServiceAccountId(app, role);
      expect(id).toMatch(/^[a-z][-a-z0-9]{4,28}[a-z0-9]$/);
      expect(id.endsWith("-" + role)).toBe(true);
      const plain = app + "-" + role;
      if (plain.length >= 6 && plain.length <= 30) expect(id).toBe(plain);
    }
  },
);

it.prop([release])(
  "tenant-scoped Memorystore IDs fit the provider limit and distinguish namespaces",
  (app) => {
    const tenant = {
      projectId: "my-project",
      clusterName: "prod",
      namespace: "blue",
      releaseName: app,
    };
    const id = cacheInstanceName(app, tenant);
    expect(id).toMatch(/^[a-z][-a-z0-9]{0,38}[a-z0-9]$/);
    expect(cacheInstanceName(app, { ...tenant, namespace: "green" })).not.toBe(id);
  },
);

it.prop([release, fc.boolean()], {
  examples: [
    ["a".repeat(33), true],
    ["b".repeat(40), false],
    ["a".repeat(32), true],
  ],
})(
  "GKE init, scaffold and composition use the same valid cluster name",
  (releaseName, autopilot) => {
    const base = {
      projectId: "my-project",
      region: "us-central1",
      releaseName,
      hosts: ["app.example.com"],
    };
    const commands = buildInitGcloudCommands({ ...base, bucket: "my-bucket", autopilot });
    const cluster = commands.find((c) => c.args[1] === "clusters")!.args[3];
    assertSafeGkeClusterName(cluster);
    if (releaseName.length <= 32) expect(cluster).toBe(releaseName + "-cluster");
    else {
      const sibling = releaseName.slice(0, -1) + (releaseName.endsWith("a") ? "b" : "a");
      expect(defaultGkeClusterName(sibling)).not.toBe(cluster);
    }
    const imageRegistry = "example.org/images";
    const infra = JSON.parse(
      generateInfrastructureJson({
        ...base,
        gcsBucket: "my-bucket",
        containerRegistry: imageRegistry,
        gatewayName: "gateway",
        routeExtensionName: "route-ext",
      }),
    );
    expect(infra.clusterName).toBe(cluster);
    const plan = gkeCluster().build({
      releaseName,
      namespace: "default",
      buildId: "v1",
      imageRegistry,
      pools: ["default"],
      defaultPool: "default",
      failurePolicy: "closed",
      infrastructure: base,
    });
    expect(plan.access).toMatchObject({ clusterName: cluster });
    expect(plan.identity).toMatchObject({ clusterName: cluster });
    expect(plan.network.podCidrs).toMatchObject({ clusterName: cluster });
    expect(plan.network.nodeCidrs).toMatchObject({ clusterName: cluster });
  },
);
