import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createK8sAdapter } from "../src/adapter.js";
import { validateConfig } from "../src/config.js";
import { parseCompositionPlan, fingerprintCompositionPlan } from "../src/composition-plan/index.js";
import { loadLocalCompositionPlan } from "../src/cli/composition-plan.js";
import {
  compileTarget,
  defineTarget,
  envoyNativeRouting,
  gatewayApiExposure,
  gkeCluster,
  httpRouteExposure,
  ingressExposure,
  kubernetesCluster,
  manualExposure,
} from "../src/target/index.js";
import { targetFingerprint } from "../src/target/components.js";
import {
  assertSafePoolName,
  buildDockerCommands,
  refreshFetchCacheStaging,
} from "../src/pipeline/images.js";
import {
  cleanupExpiredRetention,
  RETENTION_EXPIRY_ANNOTATION,
  type CleanupApi,
  type ClusterObject,
} from "../src/retention-expiry.js";
import {
  createRetentionReader,
  RETENTION_MAX_BYTES,
  signRetention,
  validateInventory,
} from "../src/retention.js";
import { mockAppPage, mockOutputs, mockRouting } from "./helpers/mock-outputs.js";
import type { K8sAdapterConfig } from "../src/types.js";

const tmpDirs: string[] = [];
const savedEnv = { ...process.env };

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string | Buffer): string {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function linuxAmd64Elf(): Buffer {
  const header = Buffer.alloc(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header.writeUInt16LE(0x3e, 18);
  return header;
}

function seedBuildProject(
  projectDir: string,
  bundleDir: string,
): {
  handler: string;
  middleware: string;
} {
  writeRel(bundleDir, "pool-server.cjs", "// pool-server");
  writeRel(bundleDir, "routing-service.cjs", "// routing-service");
  writeRel(bundleDir, "cache-handler.cjs", "// cache-handler");
  writeRel(projectDir, "package.json", JSON.stringify({ name: "app", type: "module" }));
  writeRel(projectDir, ".next/BUILD_ID", "b12345");
  const handler = writeRel(projectDir, ".next/server/app/page.js", "module.exports={}");
  const middleware = writeRel(projectDir, ".next/server/middleware.js", "module.exports={}");
  writeRel(projectDir, ".next/server/chunks/c1.js", "chunk");
  writeRel(
    projectDir,
    "node_modules/next/package.json",
    JSON.stringify({ name: "next", version: "16.3.8" }),
  );
  writeRel(projectDir, "node_modules/next/dist/server/setup-node-env.js", "//");
  writeRel(projectDir, "node_modules/next/dist/server/setup-node-env.d.ts", "export {};");
  writeRel(projectDir, "node_modules/next/dist/docs/guide.md", "# docs");
  return { handler, middleware };
}

beforeEach(() => {
  process.env = { ...savedEnv };
  delete process.env.ADAPTER_K8S_SKIP_STAGING;
  delete process.env.ADAPTER_K8S_CONFIG;
  delete process.env.IMAGE_REGISTRY;
  process.env.ADAPTER_K8S_INTERNAL_SECRET_KEY = "wave5-test-key";
  process.env.SOURCE_DATE_EPOCH = "1750000000";
});

afterEach(() => {
  process.env = { ...savedEnv };
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Wave 5: Decision #3 — build without registry vs CLI fail-closed", () => {
  it("builds a composed target with unconfigured REGISTRY and fails closed on CLI load", async () => {
    const projectDir = makeTempDir("wave5-unreg-");
    const bundleDir = makeTempDir("wave5-bundles-");
    process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
    process.env.ADAPTER_K8S_SKIP_STAGING = "1";
    const { handler } = seedBuildProject(projectDir, bundleDir);

    const cfg: K8sAdapterConfig = {
      pools: { web: { routes: ["appPages"] } },
      target: defineTarget({
        cluster: kubernetesCluster(),
        exposure: manualExposure({
          hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
        }),
      }),
    };

    const adapter = createK8sAdapter(cfg);
    await adapter.onBuildComplete!({
      routing: mockRouting(),
      outputs: mockOutputs({ appPages: [mockAppPage({ pathname: "/", filePath: handler })] }),
      projectDir,
      distDir: path.join(projectDir, ".next"),
      repoRoot: projectDir,
      config: { basePath: "", trailingSlash: false } as never,
      buildId: "b20261129a",
      nextVersion: "16.3.8",
    } as never);

    const outputDir = path.join(projectDir, ".k8s-adapter/output");
    const metadata = JSON.parse(readFileSync(path.join(outputDir, "build-metadata.json"), "utf8"));
    expect(metadata.containerRegistry).toBe("REGISTRY");
    expect(existsSync(path.join(outputDir, "composition-plan.json"))).toBe(true);

    // Default strict CLI load rejects the unconfigured REGISTRY placeholder with an actionable fix.
    expect(() => loadLocalCompositionPlan(outputDir, metadata)).toThrow(
      /image registry is unconfigured.*REGISTRY/i,
    );
  });
});

describe("Wave 5: adapter.ts cleanup, ensureConfig, shared-image, and routing-service staging", () => {
  it("cleans stale optional outputs and removed pools while preserving routing-service", async () => {
    const projectDir = makeTempDir("wave5-stale-");
    const bundleDir = makeTempDir("wave5-bundles-");
    process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
    const { handler } = seedBuildProject(projectDir, bundleDir);

    const outputDir = path.join(projectDir, ".k8s-adapter/output");
    writeRel(outputDir, "composition-plan.json", '{"stale":true}');
    writeRel(outputDir, "extension-chains.json", '{"stale":true}');
    writeRel(outputDir, "retained-build-inventory.json", '{"stale":true}');
    writeRel(outputDir, "shared-context/stale.txt", "stale");
    writeRel(outputDir, "pools/removed-pool/Dockerfile", "FROM scratch");
    writeRel(outputDir, "pool-manifest-removed-pool.json", "{}");

    const cfg: K8sAdapterConfig = {
      pools: { web: { routes: ["appPages"] } },
      provider: {
        generic: {
          gateway: {
            className: "eg",
            hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
          },
        },
      },
    };
    await createK8sAdapter(cfg).onBuildComplete!({
      routing: mockRouting(),
      outputs: mockOutputs({ appPages: [mockAppPage({ pathname: "/", filePath: handler })] }),
      projectDir,
      distDir: path.join(projectDir, ".next"),
      repoRoot: projectDir,
      config: { basePath: "", trailingSlash: false } as never,
      buildId: "b20261129b",
      nextVersion: "16.3.8",
    } as never);

    expect(existsSync(path.join(outputDir, "composition-plan.json"))).toBe(false);
    expect(existsSync(path.join(outputDir, "extension-chains.json"))).toBe(false);
    expect(existsSync(path.join(outputDir, "retained-build-inventory.json"))).toBe(false);
    expect(existsSync(path.join(outputDir, "shared-context"))).toBe(false);
    expect(existsSync(path.join(outputDir, "pools/removed-pool"))).toBe(false);
    expect(existsSync(path.join(outputDir, "pool-manifest-removed-pool.json"))).toBe(false);
    expect(existsSync(path.join(outputDir, "pools/web/Dockerfile"))).toBe(true);
    expect(existsSync(path.join(outputDir, "routing-service/Dockerfile"))).toBe(true);
    expect(existsSync(path.join(outputDir, "build-metadata.json"))).toBe(true);
  });

  it("rethrows syntax errors and missing default exports from adapter.config.mjs", async () => {
    const syntaxDir = makeTempDir("wave5-syntax-");
    writeRel(syntaxDir, "adapter.config.mjs", "export default { broken: (");
    await expect(
      createK8sAdapter().modifyConfig!(
        {} as never,
        {
          projectDir: syntaxDir,
          nextVersion: "16.3.8",
        } as never,
      ),
    ).rejects.toThrow(/Failed to load adapter config/);

    const emptyExportDir = makeTempDir("wave5-empty-");
    writeRel(emptyExportDir, "adapter.config.mjs", "export const foo = 123;");
    await expect(
      createK8sAdapter().modifyConfig!(
        {} as never,
        {
          projectDir: emptyExportDir,
          nextVersion: "16.3.8",
        } as never,
      ),
    ).rejects.toThrow(/no usable default export/);

    // Decision #4: missing variant falls back to adapter.config.mjs; empty string fails closed.
    const fallbackDir = makeTempDir("wave5-fallback-");
    writeRel(
      fallbackDir,
      "adapter.config.mjs",
      `export default { pools: { web: { routes: ["appPages"] } }, provider: { generic: { gateway: { hosts: [{ hostname: "fallback.example.com", tls: { enabled: false } }] } } } };`,
    );
    process.env.ADAPTER_K8S_CONFIG = "staging";
    const modified = await createK8sAdapter().modifyConfig!(
      {} as never,
      {
        projectDir: fallbackDir,
        nextVersion: "16.3.8",
      } as never,
    );
    expect(modified.experimental?.serverActions?.allowedOrigins).toContain("fallback.example.com");

    process.env.ADAPTER_K8S_CONFIG = "";
    await expect(
      createK8sAdapter().modifyConfig!(
        {} as never,
        {
          projectDir: fallbackDir,
          nextVersion: "16.3.8",
        } as never,
      ),
    ).rejects.toThrow(/not a valid variant name/);
  });

  it("handles hoisted monorepo node_modules, skips workspace self-symlinks and secrets, preserves sibling packages, and prunes next in shared-image", async () => {
    const repoRoot = makeTempDir("wave5-monorepo-");
    const projectDir = path.join(repoRoot, "apps/web");
    const siblingDir = path.join(repoRoot, "packages/ui");
    const bundleDir = makeTempDir("wave5-bundles-");
    process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;

    mkdirSync(projectDir, { recursive: true });
    writeRel(siblingDir, "package.json", JSON.stringify({ name: "@acme/ui", main: "index.js" }));
    writeRel(siblingDir, "index.js", "module.exports = 'ui';");
    writeRel(siblingDir, ".env.local", "SECRET=nope");
    writeRel(projectDir, ".env.production", "DB_PASS=supersecret");

    const { handler } = seedBuildProject(projectDir, bundleDir);
    // Hoist a package to repoRoot/node_modules, create a workspace self-symlink and a sibling symlink.
    writeRel(repoRoot, "node_modules/hoisted-pkg/package.json", '{"name":"hoisted-pkg"}');
    writeRel(repoRoot, "node_modules/hoisted-pkg/index.js", "module.exports = 1;");
    mkdirSync(path.join(repoRoot, "node_modules/@acme"), { recursive: true });
    symlinkSync(projectDir, path.join(repoRoot, "node_modules/@acme/web"));
    symlinkSync(siblingDir, path.join(repoRoot, "node_modules/@acme/ui"));

    const cfg: K8sAdapterConfig = {
      containerStrategy: "shared-image",
      pools: { web: { routes: ["appPages"] } },
      provider: {
        generic: {
          gateway: {
            className: "eg",
            hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
          },
        },
      },
    };
    await createK8sAdapter(cfg).onBuildComplete!({
      routing: mockRouting(),
      outputs: mockOutputs({ appPages: [mockAppPage({ pathname: "/", filePath: handler })] }),
      projectDir,
      distDir: path.join(projectDir, ".next"),
      repoRoot,
      config: { basePath: "", trailingSlash: false } as never,
      buildId: "b20261129c",
      nextVersion: "16.3.8",
    } as never);

    const sharedCtx = path.join(projectDir, ".k8s-adapter/output/shared-context");
    expect(existsSync(path.join(sharedCtx, "node_modules/hoisted-pkg/index.js"))).toBe(true);
    expect(existsSync(path.join(sharedCtx, "node_modules/@acme/ui/index.js"))).toBe(true);
    expect(existsSync(path.join(sharedCtx, "node_modules/@acme/ui/.env.local"))).toBe(false);
    // Self-symlink must NOT be dereferenced into node_modules/@acme/web.
    expect(existsSync(path.join(sharedCtx, "node_modules/@acme/web"))).toBe(false);
    // Build-only Next files (declarations, docs) were pruned in shared-image mode too.
    expect(
      existsSync(path.join(sharedCtx, "node_modules/next/dist/server/setup-node-env.d.ts")),
    ).toBe(false);
    expect(existsSync(path.join(sharedCtx, "node_modules/next/dist/docs/guide.md"))).toBe(false);
    expect(
      existsSync(path.join(sharedCtx, "node_modules/next/dist/server/setup-node-env.js")),
    ).toBe(true);
  });

  it("protects CJS package.json and runtime bundle from traced middleware assets and prunes foreign Sharp in routing-service", async () => {
    const projectDir = makeTempDir("wave5-mw-");
    const bundleDir = makeTempDir("wave5-bundles-");
    process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
    const { handler, middleware } = seedBuildProject(projectDir, bundleDir);

    const esmPkg = writeRel(
      projectDir,
      "package.json",
      JSON.stringify({ name: "app", type: "module" }),
    );
    const bogusBundle = writeRel(projectDir, "routing-service.cjs", "// poisoned");
    const darwinSharp = writeRel(
      projectDir,
      "node_modules/@img/sharp-darwin-arm64/lib/sharp.node",
      Buffer.from("cffaedfe", "hex"),
    );
    const linuxSharp = writeRel(
      projectDir,
      "node_modules/@img/sharp-linux-x64/lib/sharp.node",
      linuxAmd64Elf(),
    );

    const cfg: K8sAdapterConfig = {
      pools: { web: { routes: ["appPages"] } },
      provider: {
        generic: {
          gateway: {
            className: "eg",
            hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
          },
        },
      },
    };
    await createK8sAdapter(cfg).onBuildComplete!({
      routing: mockRouting(),
      outputs: mockOutputs({
        appPages: [mockAppPage({ pathname: "/", filePath: handler })],
        middleware: {
          id: "middleware",
          pathname: "/_middleware",
          filePath: middleware,
          runtime: "nodejs",
          assets: {
            "package.json": esmPkg,
            "routing-service.cjs": bogusBundle,
            "node_modules/@img/sharp-darwin-arm64/lib/sharp.node": darwinSharp,
            "node_modules/@img/sharp-linux-x64/lib/sharp.node": linuxSharp,
          },
        } as never,
      }),
      projectDir,
      distDir: path.join(projectDir, ".next"),
      repoRoot: projectDir,
      config: { basePath: "", trailingSlash: false } as never,
      buildId: "b20261129d",
      nextVersion: "16.3.8",
    } as never);

    const routingCtx = path.join(projectDir, ".k8s-adapter/output/routing-service/context");
    expect(JSON.parse(readFileSync(path.join(routingCtx, "package.json"), "utf8"))).toEqual({
      name: "app",
      type: "commonjs",
    });
    expect(readFileSync(path.join(routingCtx, "routing-service.cjs"), "utf8")).toBe(
      "// routing-service",
    );
    expect(existsSync(path.join(routingCtx, "node_modules/@img/sharp-darwin-arm64"))).toBe(false);
    expect(
      existsSync(path.join(routingCtx, "node_modules/@img/sharp-linux-x64/lib/sharp.node")),
    ).toBe(true);
  });
});

describe("Wave 5: config.ts, composition-plan/parse.ts, target, and pipeline/images.ts strictness", () => {
  const validGeneric = {
    pools: { web: { routes: ["appPages"] } },
    provider: {
      generic: {
        gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] },
      },
    },
  };

  it("validates non-object config, routingService, containerStrategy, generic nodeCidrs, cache, and pool routes", () => {
    expect(() => validateConfig(null)).toThrow(/plain object/);
    expect(() => validateConfig([])).toThrow(/plain object/);
    expect(() => validateConfig({ ...validGeneric, containerStrategy: "bogus" })).toThrow(
      /containerStrategy/,
    );
    expect(() =>
      validateConfig({ ...validGeneric, routingService: { failureMode: "sometimes" } }),
    ).toThrow(/failureMode/);
    expect(() =>
      validateConfig({ ...validGeneric, routingService: { requestTimeoutMs: -1 } }),
    ).toThrow(/requestTimeoutMs/);
    expect(() =>
      validateConfig({ ...validGeneric, routingService: { requestTimeoutMs: 0 } }),
    ).not.toThrow();
    expect(() =>
      validateConfig({
        ...validGeneric,
        provider: {
          generic: {
            ...validGeneric.provider.generic,
            nodeCidrs: ["not-a-cidr"],
          },
        },
      }),
    ).toThrow(/provider\.generic\.nodeCidrs/);
    expect(() => validateConfig({ ...validGeneric, cache: { enabled: "yes" } })).toThrow(
      /cache\.enabled/,
    );
    expect(() =>
      validateConfig({ ...validGeneric, cache: { enabled: false, provider: "memcached" } }),
    ).toThrow(/cache\.provider/);
    expect(() =>
      validateConfig({
        ...validGeneric,
        pools: { web: { routes: [""] } },
      }),
    ).toThrow(/at least one route/);
  });

  it("rejects unsafe GCP IDs, primitive/array body, __proto__, List/SecretList, and mismatched ownership/cluster/registry in parseCompositionPlan", () => {
    const compiled = compileTarget(
      defineTarget({
        cluster: gkeCluster({ projectId: "sample-project", region: "us-central1" }),
        exposure: gatewayApiExposure({
          className: "gke-l7-global-external-managed",
          hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
          ingressSources: { cidrs: ["130.211.0.0/22"], podSelectors: [] },
        }),
      }),
      {
        releaseName: "demo",
        namespace: "apps",
        buildId: "b1",
        imageRegistry: "europe-west1-docker.pkg.dev/shared-registry/app-repo",
        pools: ["web"],
        defaultPool: "web",
        failurePolicy: "closed",
      },
    );

    // Cross-region/cross-project Artifact Registry parsed into digestLookup/retained/diagnostics.
    expect(compiled.plan.target.registry.digestLookup).toEqual({
      kind: "gcp-artifact-registry",
      projectId: "shared-registry",
    });
    expect(compiled.plan.operations.cleanup.retained).toContainEqual({
      kind: "gcp-artifact-registry",
      projectId: "shared-registry",
      region: "europe-west1",
      repository: "app-repo",
    });

    // Primitive & array body rejected
    const badBody = structuredClone(compiled.plan) as unknown as Record<string, any>;
    badBody.operations.resources.objects[0].body = "not-an-object";
    expect(() => parseCompositionPlan(badBody)).toThrow(/body.*expected an object/i);
    badBody.operations.resources.objects[0].body = [1, 2];
    expect(() => parseCompositionPlan(badBody)).toThrow(/body.*expected an object/i);

    // Forbidden __proto__ key rejected (via JSON.parse to create own __proto__ property)
    const protoPlan = JSON.parse(
      JSON.stringify(compiled.plan).replace('"spec":{', '"spec":{"__proto__":{"polluted":true},'),
    );
    expect(() => parseCompositionPlan(protoPlan)).toThrow(/forbidden property name/i);

    // List and SecretList kinds rejected
    for (const kind of ["List", "SecretList"]) {
      const listPlan = structuredClone(compiled.plan) as unknown as Record<string, any>;
      listPlan.operations.resources.objects[0].kind = kind;
      expect(() => parseCompositionPlan(listPlan)).toThrow(new RegExp(`cannot emit ${kind}`));
    }

    // Mismatched helmRelease ownership rejected
    const badHelm = structuredClone(compiled.plan) as unknown as Record<string, any>;
    badHelm.operations.cleanup.kubernetes.contributedObjects[0].ownership.helmRelease.namespace =
      "other-ns";
    expect(() => parseCompositionPlan(badHelm)).toThrow(/helmRelease ownership/i);

    // GKE identity/access mismatch rejected
    const badGke = structuredClone(compiled.plan) as unknown as Record<string, any>;
    badGke.target.access.clusterName = "other-cluster";
    expect(() => parseCompositionPlan(badGke)).toThrow(/must reference the same GKE cluster/i);

    // Registry authentication host mismatch rejected
    const badReg = structuredClone(compiled.plan) as unknown as Record<string, any>;
    badReg.target.registry.authentication.registryHost = "us-central1-docker.pkg.dev";
    expect(() => parseCompositionPlan(badReg)).toThrow(/must match repository host/i);

    // Invalid GKE cluster name (>40 chars or metacharacters) rejected
    const badCluster = structuredClone(compiled.plan) as unknown as Record<string, any>;
    badCluster.target.identity.clusterName = "a".repeat(41);
    badCluster.target.access.clusterName = "a".repeat(41);
    expect(() => parseCompositionPlan(badCluster)).toThrow(/GKE cluster name/i);
  });

  it("canonicalizes targetFingerprint, gates ingressExposure spec.tls, validates envoyNativeRouting & plumbs routingRequestTimeoutMs", () => {
    expect(targetFingerprint({ a: 1, b: undefined })).toBe(targetFingerprint({ a: 1 }));
    // Ordered arrays stay ordered
    expect(targetFingerprint({ rules: [1, 2] })).not.toBe(targetFingerprint({ rules: [2, 1] }));

    // Hosts change alters targetFingerprint even for manualExposure (which emits no objects)
    const fp1 = compileTarget(
      defineTarget({
        cluster: kubernetesCluster(),
        exposure: manualExposure({
          hosts: [{ hostname: "a.example.com", tls: { enabled: false } }],
        }),
      }),
      {
        releaseName: "demo",
        namespace: "apps",
        buildId: "b1",
        imageRegistry: "ghcr.io/org/app",
        pools: ["web"],
        defaultPool: "web",
        failurePolicy: "closed",
      },
    ).plan.target.fingerprint;
    const fp2 = compileTarget(
      defineTarget({
        cluster: kubernetesCluster(),
        exposure: manualExposure({
          hosts: [{ hostname: "b.example.com", tls: { enabled: false } }],
        }),
      }),
      {
        releaseName: "demo",
        namespace: "apps",
        buildId: "b1",
        imageRegistry: "ghcr.io/org/app",
        pools: ["web"],
        defaultPool: "web",
        failurePolicy: "closed",
      },
    ).plan.target.fingerprint;
    expect(fp1).not.toBe(fp2);

    // ingressExposure does not emit spec.tls when tls.enabled is false even if tlsSecretName is passed
    const ing = compileTarget(
      defineTarget({
        cluster: kubernetesCluster(),
        exposure: ingressExposure({
          className: "nginx",
          hosts: [{ hostname: "plain.example.com", tls: { enabled: false } }],
          tlsSecretName: "unused-tls",
          ingressSources: { cidrs: ["10.0.0.0/8"], podSelectors: [] },
        }),
      }),
      {
        releaseName: "demo",
        namespace: "apps",
        buildId: "b1",
        imageRegistry: "ghcr.io/org/app",
        pools: ["web"],
        defaultPool: "web",
        failurePolicy: "closed",
      },
    );
    const ingressObj = ing.plan.operations.resources.objects.find((o) => o.kind === "Ingress");
    expect((ingressObj?.body?.spec as Record<string, unknown>)?.tls).toBeUndefined();

    // envoyNativeRouting validates options eagerly and inherits routingRequestTimeoutMs
    expect(() => envoyNativeRouting({ messageTimeoutMs: 0 })).toThrow(/messageTimeoutMs/);
    expect(() => envoyNativeRouting({ escapedSlashes: "bad" as never })).toThrow(/escapedSlashes/);
    expect(() =>
      gatewayApiExposure({
        className: "eg",
        hosts: [{ hostname: "a.example.com", tls: { enabled: false } }],
        ingressSources: { cidrs: ["10.0.0.0/8"], podSelectors: [] },
        addresses: [{ type: "IPAddress", value: "1.2.3.4\nInjected" }],
      }),
    ).toThrow(/control characters/);
    expect(() =>
      httpRouteExposure({
        className: "eg",
        parentRefs: [{ name: "gw", sectionName: "a".repeat(254) }],
        hosts: [{ hostname: "a.example.com", tls: { enabled: false } }],
        ingressSources: { cidrs: ["10.0.0.0/8"], podSelectors: [] },
      }),
    ).toThrow(/sectionName/);

    const envoyCompiled = compileTarget(
      defineTarget({
        cluster: kubernetesCluster(),
        exposure: gatewayApiExposure({
          className: "eg",
          hosts: [{ hostname: "a.example.com", tls: { enabled: false } }],
          ingressSources: { cidrs: ["10.0.0.0/8"], podSelectors: [] },
        }),
        routing: envoyNativeRouting(),
      }),
      {
        releaseName: "demo",
        namespace: "apps",
        buildId: "b1",
        imageRegistry: "ghcr.io/org/app",
        pools: ["web"],
        defaultPool: "web",
        failurePolicy: "closed",
        routingRequestTimeoutMs: 12_000,
      },
    );
    const eep = envoyCompiled.plan.operations.resources.objects.find(
      (o) => o.kind === "EnvoyExtensionPolicy",
    );
    expect(
      (eep?.body?.spec as { extProc: Array<{ messageTimeout: string }> })?.extProc[0]
        ?.messageTimeout,
    ).toBe("12s");
    expect(fingerprintCompositionPlan(envoyCompiled.plan)).toMatch(/^sha256:/);
  });

  it("reserves origin pool and validates inputs at pipeline/images.ts consumption sites", () => {
    expect(() => assertSafePoolName("origin")).toThrow(/reserved for the portable entrypoint/);
    expect(() =>
      buildDockerCommands({
        pools: ["origin"],
        buildId: "b1",
        registry: "ghcr.io/org/app",
        outputDir: "/tmp/out",
        containerStrategy: "traced-assets",
      }),
    ).toThrow(/reserved/);
    expect(() =>
      buildDockerCommands({
        pools: ["web"],
        buildId: "b1",
        registry: "REGISTRY",
        outputDir: "/tmp/out",
        containerStrategy: "traced-assets",
      }),
    ).toThrow(/Invalid image registry/);
    expect(() =>
      refreshFetchCacheStaging("/tmp/proj", "/tmp/out", {
        distDir: ".next",
        pools: ["../escape"],
        containerStrategy: "traced-assets",
      }),
    ).toThrow(/Invalid pool name/);
  });
});

describe("Wave 5: retention pagination, scaleTargetRef.kind, bounded read, and empty dpl guard", () => {
  it("paginates Deployments, Services, and HPAs via metadata.continue and ignores non-Deployment HPAs", async () => {
    const state = {
      buildId: "new",
      previousBuildId: "old",
      generation: 2,
      poolTopologies: { new: ["web"], old: ["web"] },
    };
    const dep: ClusterObject = {
      metadata: {
        name: "rel-web-old",
        uid: "u1",
        resourceVersion: "5",
        labels: {
          "app.kubernetes.io/name": "rel",
          "app.kubernetes.io/component": "web",
          "app.kubernetes.io/version": "old",
        },
        annotations: {
          [RETENTION_EXPIRY_ANNOTATION]: JSON.stringify({ buildId: "old", expiresAt: 1000 }),
        },
      },
      spec: { replicas: 1 },
    };
    const api: CleanupApi = {
      get: vi.fn(async (reqPath: string) => {
        if (reqPath.includes("/configmaps/")) {
          return {
            metadata: { name: "rel-adapter-state" },
            data: { "state.json": JSON.stringify(state) },
          };
        }
        if (reqPath.includes("/deployments?")) {
          if (!reqPath.includes("continue=")) {
            return { metadata: { name: "", continue: "dep-p2" }, items: [] };
          }
          return { metadata: { name: "" }, items: [structuredClone(dep)] };
        }
        if (reqPath.includes("/services?")) {
          if (!reqPath.includes("continue=")) {
            return { metadata: { name: "", continue: "svc-p2" }, items: [] };
          }
          return {
            metadata: { name: "" },
            items: [
              {
                metadata: { name: "rel-web" },
                spec: { selector: { "app.kubernetes.io/version": "new" } },
              },
            ],
          };
        }
        if (reqPath.includes("/horizontalpodautoscalers?")) {
          if (!reqPath.includes("continue=")) {
            return {
              metadata: { name: "", continue: "hpa-p2" },
              // Non-Deployment HPA with same name must not block scaling the Deployment.
              items: [
                {
                  metadata: { name: "sts-hpa" },
                  spec: { scaleTargetRef: { kind: "StatefulSet", name: "rel-web-old" } },
                },
              ],
            };
          }
          return { metadata: { name: "" }, items: [] };
        }
        throw new Error(`Unexpected path ${reqPath}`);
      }),
      patch: vi.fn(async () => {}),
    };

    expect(await cleanupExpiredRetention(api, "rel", "ns", 2000)).toBe(1);
    expect(api.patch).toHaveBeenCalledTimes(1);

    // Bounded pagination still fails closed if continue never terminates.
    const infiniteApi: CleanupApi = {
      get: vi.fn(async (reqPath: string) => {
        if (reqPath.includes("/configmaps/")) {
          return {
            metadata: { name: "rel-adapter-state" },
            data: { "state.json": JSON.stringify(state) },
          };
        }
        return { metadata: { name: "", continue: "forever" }, items: [] };
      }),
      patch: vi.fn(async () => {}),
    };
    await expect(cleanupExpiredRetention(infiniteApi, "rel", "ns", 2000)).rejects.toThrow(
      /Incomplete retention cleanup list/,
    );
  });

  it("accepts 128-char buildId, guards empty deploymentId hints, and enforces bounded retention file reads", async () => {
    const longBuildId = `b${"a".repeat(127)}`;
    expect(() =>
      validateInventory({
        buildId: longBuildId,
        deploymentId: "",
        defaultPool: "web",
        pools: ["web"],
        gracePeriodSeconds: 60,
        assets: ["/_next/static/immutable/chunk.js"],
        actions: ["a".repeat(40)],
      }),
    ).not.toThrow();

    const dir = makeTempDir("wave5-ret-");
    const retFile = path.join(dir, "retention.json");
    const secret = "s3cr3t";
    const own = {
      buildId: "newbuild",
      deploymentId: "",
      defaultPool: "web",
      pools: ["web"],
      gracePeriodSeconds: 60,
      assets: [],
      actions: [],
      origin: "http://127.0.0.1:3001",
      expiresAt: Date.now() + 60_000,
    };
    const peer = {
      buildId: "oldbuild",
      deploymentId: "",
      defaultPool: "web",
      pools: ["web"],
      gracePeriodSeconds: 60,
      assets: ["/_next/static/immutable/old.js"],
      actions: ["b".repeat(40)],
      origin: "http://127.0.0.1:3002",
      expiresAt: Date.now() + 60_000,
    };
    const signed = signRetention([own, peer], secret);
    writeFileSync(retFile, JSON.stringify({ newbuild: signed }));

    const reader = createRetentionReader({ file: retFile, buildId: "newbuild", secret });
    // Empty `?dpl=` must NOT match empty `own.deploymentId` and skip peer asset routing.
    const resolved = await reader(
      new URL("http://app.example.com/_next/static/immutable/old.js?dpl="),
      "GET",
    );
    expect(resolved?.buildId).toBe("oldbuild");

    // Oversized file (> RETENTION_MAX_BYTES) fails closed without trusting payload.
    const hugeFile = path.join(dir, "huge.json");
    writeFileSync(hugeFile, "x".repeat(RETENTION_MAX_BYTES + 1024));
    const hugeReader = createRetentionReader({ file: hugeFile, buildId: "newbuild", secret });
    expect(
      await hugeReader(new URL("http://app.example.com/_next/static/immutable/old.js"), "GET"),
    ).toBeUndefined();
  });
});

describe("Wave 5: writeOutputFile tightens mode on existing secret chart templates", () => {
  it("enforces 0600 on pre-existing secret templates", async () => {
    const projectDir = makeTempDir("wave5-chmod-");
    const bundleDir = makeTempDir("wave5-bundles-");
    process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
    process.env.ADAPTER_K8S_SKIP_STAGING = "1";
    const { handler } = seedBuildProject(projectDir, bundleDir);

    const cfg: K8sAdapterConfig = {
      pools: { web: { routes: ["appPages"] } },
      provider: {
        generic: {
          gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] },
        },
      },
    };
    await createK8sAdapter(cfg).onBuildComplete!({
      routing: mockRouting(),
      outputs: mockOutputs({ appPages: [mockAppPage({ pathname: "/", filePath: handler })] }),
      projectDir,
      distDir: path.join(projectDir, ".next"),
      repoRoot: projectDir,
      config: { basePath: "", trailingSlash: false } as never,
      buildId: "b20261129e",
      nextVersion: "16.3.8",
    } as never);

    const secretTemplate = path.join(
      projectDir,
      ".k8s-adapter/output/chart/templates/internal-secret.yaml",
    );
    expect(existsSync(secretTemplate)).toBe(true);
    // Loosen perms, then verify the next build writes it mode 0600.
    chmodSync(secretTemplate, 0o644);
    expect(statSync(secretTemplate).mode & 0o777).toBe(0o644);
    await createK8sAdapter(cfg).onBuildComplete!({
      routing: mockRouting(),
      outputs: mockOutputs({ appPages: [mockAppPage({ pathname: "/", filePath: handler })] }),
      projectDir,
      distDir: path.join(projectDir, ".next"),
      repoRoot: projectDir,
      config: { basePath: "", trailingSlash: false } as never,
      buildId: "b20261129f",
      nextVersion: "16.3.8",
    } as never);
    expect(statSync(secretTemplate).mode & 0o777).toBe(0o600);
  });
});

describe("Wave 5 Codex review fixes", () => {
  it("P1: rejects ConfigMapList and any list-shaped manifest body with top-level items", () => {
    const compiled = compileTarget(
      defineTarget({
        cluster: kubernetesCluster(),
        exposure: gatewayApiExposure({
          className: "eg",
          hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
          ingressSources: { cidrs: ["10.0.0.0/8"], podSelectors: [] },
        }),
      }),
      {
        releaseName: "demo",
        namespace: "apps",
        buildId: "b1",
        imageRegistry: "ghcr.io/org/app",
        pools: ["web"],
        defaultPool: "web",
        failurePolicy: "closed",
      },
    );

    const cmList = structuredClone(compiled.plan) as unknown as Record<string, any>;
    cmList.operations.resources.objects[0].kind = "ConfigMapList";
    expect(() => parseCompositionPlan(cmList)).toThrow(/cannot emit ConfigMapList/);

    const wrappedSecret = structuredClone(compiled.plan) as unknown as Record<string, any>;
    wrappedSecret.operations.resources.objects[0].apiVersion = "v1";
    wrappedSecret.operations.resources.objects[0].kind = "ConfigMap";
    wrappedSecret.operations.resources.objects[0].resource = "configmaps";
    wrappedSecret.operations.resources.objects[0].body = {
      items: [
        {
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: "smuggled", namespace: "other-ns" },
          stringData: { k: "v" },
        },
      ],
    };
    expect(() => parseCompositionPlan(wrappedSecret)).toThrow(/list-shaped manifest bodies/i);
  });

  it("P2: rejects falsy wrapped config exports instead of falling back to GKE defaults", async () => {
    for (const badValue of ["false", "0", '""', "null", "[]"]) {
      const dir = makeTempDir("wave5-falsy-cfg-");
      writeRel(dir, "adapter.config.mjs", `export default { config: ${badValue} };`);
      await expect(
        createK8sAdapter().modifyConfig!(
          {} as never,
          {
            projectDir: dir,
            nextVersion: "16.3.8",
          } as never,
        ),
      ).rejects.toThrow(/invalid config value/i);
    }
  });

  it("P2: preserves monorepo root vs app-local dependency resolution and avoids mixed files in shared-image", async () => {
    const repoRoot = makeTempDir("wave5-mono-ver-");
    const projectDir = path.join(repoRoot, "apps/web");
    const siblingDir = path.join(repoRoot, "packages/ui");
    const bundleDir = makeTempDir("wave5-bundles-");
    process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;

    mkdirSync(projectDir, { recursive: true });
    writeRel(
      siblingDir,
      "package.json",
      JSON.stringify({ name: "@acme/ui", main: "index.js", dependencies: { dep: "1.0.0" } }),
    );
    writeRel(siblingDir, "index.js", `module.exports = require("dep");`);

    const { handler } = seedBuildProject(projectDir, bundleDir);
    // Root has dep@1 (with an extra v1-only file); app has dep@2.
    writeRel(
      repoRoot,
      "node_modules/dep/package.json",
      '{"name":"dep","version":"1.0.0","main":"index.js"}',
    );
    writeRel(repoRoot, "node_modules/dep/index.js", 'module.exports = "v1";');
    writeRel(repoRoot, "node_modules/dep/v1-only.js", 'module.exports = "stale";');
    writeRel(
      projectDir,
      "node_modules/dep/package.json",
      '{"name":"dep","version":"2.0.0","main":"index.js"}',
    );
    writeRel(projectDir, "node_modules/dep/index.js", 'module.exports = "v2";');
    mkdirSync(path.join(repoRoot, "node_modules/@acme"), { recursive: true });
    symlinkSync(siblingDir, path.join(repoRoot, "node_modules/@acme/ui"));

    const cfg: K8sAdapterConfig = {
      containerStrategy: "shared-image",
      pools: { web: { routes: ["appPages"] } },
      provider: {
        generic: {
          gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] },
        },
      },
    };
    await createK8sAdapter(cfg).onBuildComplete!({
      routing: mockRouting(),
      outputs: mockOutputs({ appPages: [mockAppPage({ pathname: "/", filePath: handler })] }),
      projectDir,
      distDir: path.join(projectDir, ".next"),
      repoRoot,
      config: { basePath: "", trailingSlash: false } as never,
      buildId: "b20261129g",
      nextVersion: "16.3.8",
    } as never);

    const sharedCtx = path.join(projectDir, ".k8s-adapter/output/shared-context");
    const appReq = createRequire(path.join(sharedCtx, "package.json"));
    // App resolves app-local dep@2, sibling workspace resolves root dep@1!
    expect(appReq("dep")).toBe("v2");
    expect(appReq("@acme/ui")).toBe("v1");
    // Root v1-only file did not bleed into the app's dep@2 directory.
    expect(existsSync(path.join(sharedCtx, "node_modules/dep/v1-only.js"))).toBe(false);
  });

  it("P2: removes stale build-metadata.json before chart cleanup so partial failures leave no completion marker", async () => {
    const projectDir = makeTempDir("wave5-meta-order-");
    const bundleDir = makeTempDir("wave5-bundles-");
    process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
    process.env.ADAPTER_K8S_SKIP_STAGING = "1";
    const { handler } = seedBuildProject(projectDir, bundleDir);

    const outputDir = path.join(projectDir, ".k8s-adapter/output");
    writeRel(outputDir, "build-metadata.json", JSON.stringify({ buildId: "stale" }));
    const lockedDir = path.join(outputDir, "chart/locked");
    writeRel(lockedDir, "keep.yaml", "stale: true");
    // Make lockedDir non-writable so removing chart/ fails mid-cleanup (when not running as root).
    chmodSync(lockedDir, 0o555);
    const cfg: K8sAdapterConfig = {
      pools: { web: { routes: ["appPages"] } },
      provider: {
        generic: {
          gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] },
        },
      },
    };
    try {
      if (process.getuid?.() !== 0) {
        await expect(
          createK8sAdapter(cfg).onBuildComplete!({
            routing: mockRouting(),
            outputs: mockOutputs({ appPages: [mockAppPage({ pathname: "/", filePath: handler })] }),
            projectDir,
            distDir: path.join(projectDir, ".next"),
            repoRoot: projectDir,
            config: { basePath: "", trailingSlash: false } as never,
            buildId: "b20261129h",
            nextVersion: "16.3.8",
          } as never),
        ).rejects.toThrow();
        expect(existsSync(path.join(outputDir, "build-metadata.json"))).toBe(false);
      }
    } finally {
      chmodSync(lockedDir, 0o755);
    }
  });

  it("P2: supports routingService.requestTimeoutMs: 0 end-to-end on legacy generic builds", async () => {
    const projectDir = makeTempDir("wave5-timeout0-");
    const bundleDir = makeTempDir("wave5-bundles-");
    process.env.ADAPTER_K8S_BUNDLE_DIR = bundleDir;
    process.env.ADAPTER_K8S_SKIP_STAGING = "1";
    const { handler } = seedBuildProject(projectDir, bundleDir);

    const cfg: K8sAdapterConfig = {
      pools: { web: { routes: ["appPages"] } },
      routingService: { requestTimeoutMs: 0 },
      provider: {
        generic: {
          gateway: { hosts: [{ hostname: "app.example.com", tls: { enabled: false } }] },
        },
      },
    };
    await createK8sAdapter(cfg).onBuildComplete!({
      routing: mockRouting(),
      outputs: mockOutputs({ appPages: [mockAppPage({ pathname: "/", filePath: handler })] }),
      projectDir,
      distDir: path.join(projectDir, ".next"),
      repoRoot: projectDir,
      config: { basePath: "", trailingSlash: false } as never,
      buildId: "b20261129i",
      nextVersion: "16.3.8",
    } as never);

    const chartDir = path.join(projectDir, ".k8s-adapter/output/chart/templates");
    expect(readFileSync(path.join(chartDir, "routing-service-deployment.yaml"), "utf8")).toContain(
      'name: ROUTING_REQUEST_TIMEOUT_MS\n              value: "0"',
    );
    expect(readFileSync(path.join(chartDir, "envoy-extension-policy.yaml"), "utf8")).toContain(
      "messageTimeout: 4s",
    );
  });
});
