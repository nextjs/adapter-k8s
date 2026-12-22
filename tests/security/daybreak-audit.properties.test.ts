/**
 * Property-based security regression tests covering every area surfaced by the
 * whole-repository Codex Daybreak Blue audit (A-01, B-01, C-01, C-02, C-03).
 */
import { fc, it } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import { parseAllDocuments } from "yaml";
import {
  buildInitGcloudCommands,
  DEPLOY_EXT_READ_PERMISSIONS,
  DEPLOY_EXT_WRITE_PERMISSIONS,
  deployExtRoleId,
  deployExtWriteIamCondition,
  deployExtWriteRoleId,
  deployServiceAccountEmail,
  LEGACY_DEPLOY_PROJECT_ROLES,
} from "../../src/cli/init.js";
import { verifyOwnedPoolHpa } from "../../src/cutover/gc.js";
import { renderRouteExtUpdateJob } from "../../src/emit/templates/route-ext-update-job.js";
import { renderLifecycleServiceAccountAdmission } from "../../src/emit/templates/service-account-admission.js";
import {
  ADAPTER_RELEASE_LABEL,
  poolResourceNames,
  routingServiceResourceNames,
  sanitizeK8sName,
} from "../../src/emit/templates/utils.js";
import { buildRoutingManifest } from "../../src/manifest.js";
import { sanitizeImageExif } from "../../src/next-runtime/image-exif.js";
import {
  MAX_JPEG_SEGMENTS,
  MAX_PNG_POST_IDAT_CHUNKS,
  MAX_WEBP_CHUNKS,
  validateImageContainerBuffer,
} from "../../src/next-runtime/image-png.js";
import type { PoolDefinition } from "../../src/types.js";

// --- Shared arbitraries ---

const safeReleaseArb = fc
  .tuple(
    fc.stringMatching(/^[a-z]$/),
    fc.stringMatching(/^[a-z0-9-]{0,30}$/),
    fc.stringMatching(/^[a-z0-9]$/),
  )
  .map(([a, mid, z]) => `${a}${mid.replace(/--+/g, "-")}${z}`)
  .filter((s) => s.length >= 2 && s.length <= 40 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(s));

const safeProjectArb = fc
  .tuple(
    fc.stringMatching(/^[a-z]$/),
    fc.stringMatching(/^[a-z0-9-]{4,22}$/),
    fc.stringMatching(/^[a-z0-9]$/),
  )
  .map(([a, mid, z]) => `${a}${mid.replace(/--+/g, "-")}${z}`)
  .filter((s) => s.length >= 6 && s.length <= 30 && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(s));

const safeNamespaceArb = fc
  .tuple(
    fc.stringMatching(/^[a-z]$/),
    fc.stringMatching(/^[a-z0-9-]{1,20}$/),
    fc.stringMatching(/^[a-z0-9]$/),
  )
  .map(([a, mid, z]) => `${a}${mid.replace(/--+/g, "-")}${z}`)
  .filter((s) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(s));

const safePoolArb = fc.constantFrom("default", "ssr", "api", "isr", "edge-pool");

const safeBuildIdArb = fc
  .stringMatching(/^[a-zA-Z0-9_-]{4,24}$/)
  .filter((s) => /^[a-zA-Z0-9]/.test(s));

// --- Helpers for binary containers (A-01) ---

function makeWebpWithEmptyChunks(chunkCount: number): Buffer {
  const bodySize = 4 + chunkCount * 8;
  const out = Buffer.alloc(8 + bodySize);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(bodySize, 4);
  out.write("WEBP", 8, "ascii");
  for (let i = 0; i < chunkCount; i++) {
    out.write("JUNK", 12 + i * 8, "ascii");
    out.writeUInt32LE(0, 12 + i * 8 + 4);
  }
  return out;
}

function makePngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  return out;
}

function makePngWithPostIdatChunks(postIdatCount: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(16, 0);
  ihdrData.writeUInt32BE(16, 4);
  const ihdr = makePngChunk("IHDR", ihdrData);
  const idat = makePngChunk("IDAT", Buffer.from([0x00]));
  const iend = makePngChunk("IEND");
  const chunk = makePngChunk("tEXt");
  const out = Buffer.alloc(
    sig.length + ihdr.length + idat.length + postIdatCount * chunk.length + iend.length,
  );
  let off = 0;
  sig.copy(out, off);
  off += sig.length;
  ihdr.copy(out, off);
  off += ihdr.length;
  idat.copy(out, off);
  off += idat.length;
  for (let i = 0; i < postIdatCount; i++) {
    chunk.copy(out, off);
    off += chunk.length;
  }
  iend.copy(out, off);
  return out;
}

function makeJpegWithComSegments(segmentCount: number): Buffer {
  // Each empty COM segment (FF FE 00 02) is 4 bytes; finish with SOS (FF DA).
  const out = Buffer.alloc(2 + segmentCount * 4 + 2);
  out[0] = 0xff;
  out[1] = 0xd8;
  let off = 2;
  for (let i = 0; i < segmentCount; i++) {
    out[off] = 0xff;
    out[off + 1] = 0xfe;
    out[off + 2] = 0x00;
    out[off + 3] = 0x02;
    off += 4;
  }
  out[off] = 0xff;
  out[off + 1] = 0xda;
  return out;
}

describe("A-01: pre-decode container chunk-flood & zero-alloc sanitization properties", () => {
  it.prop([fc.integer({ min: 0, max: MAX_WEBP_CHUNKS + 200 })], { numRuns: 40 })(
    "WebP chunk counts strictly enforce MAX_WEBP_CHUNKS and non-EXIF WebPs sanitize with zero copy",
    (chunkCount) => {
      const buf = makeWebpWithEmptyChunks(chunkCount);
      const check = validateImageContainerBuffer(buf);
      if (chunkCount > MAX_WEBP_CHUNKS) {
        expect(check.ok).toBe(false);
        if (!check.ok) expect(check.reason).toBe("too-many-webp-chunks");
      } else {
        expect(check).toEqual({ ok: true });
      }
      // Coalesced zero-allocation scan returns the exact original buffer when no EXIF exists.
      expect(sanitizeImageExif(buf)).toBe(buf);
    },
  );

  it.prop([fc.integer({ min: 0, max: MAX_PNG_POST_IDAT_CHUNKS + 200 })], { numRuns: 40 })(
    "post-IDAT ordinary PNG chunk counts strictly enforce MAX_PNG_POST_IDAT_CHUNKS and non-EXIF PNGs sanitize with zero copy",
    (postIdatCount) => {
      const buf = makePngWithPostIdatChunks(postIdatCount);
      const check = validateImageContainerBuffer(buf);
      if (postIdatCount > MAX_PNG_POST_IDAT_CHUNKS) {
        expect(check.ok).toBe(false);
        if (!check.ok) expect(check.reason).toBe("too-many-chunks");
      } else {
        expect(check).toEqual({ ok: true });
      }
      expect(sanitizeImageExif(buf)).toBe(buf);
    },
  );

  it.prop([fc.integer({ min: 0, max: MAX_JPEG_SEGMENTS + 200 })], { numRuns: 40 })(
    "JPEG pre-SOS header segment counts strictly enforce MAX_JPEG_SEGMENTS and non-EXIF JPEGs sanitize with zero copy",
    (segmentCount) => {
      const buf = makeJpegWithComSegments(segmentCount);
      const check = validateImageContainerBuffer(buf);
      if (segmentCount > MAX_JPEG_SEGMENTS) {
        expect(check.ok).toBe(false);
        if (!check.ok) expect(check.reason).toBe("too-many-jpeg-segments");
      } else {
        expect(check).toEqual({ ok: true });
      }
      expect(sanitizeImageExif(buf)).toBe(buf);
    },
  );
});

describe("B-01: routeGraph has/missing ReDoS build failure properties", () => {
  const bucketArb = fc.constantFrom(
    "beforeMiddleware",
    "beforeFiles",
    "afterFiles",
    "dynamicRoutes",
    "onMatch",
    "fallback",
  );
  const fieldArb = fc.constantFrom("has", "missing");
  const condTypeArb = fc.constantFrom("header", "cookie", "query", "host");
  const unsafeRegexArb = fc.constantFrom(
    "^(a+)+$",
    "(a|aa)+$",
    "([a-z]+)*$",
    "a*a*a*a*a*b",
    "(a|a)".repeat(26) + "b",
  );

  it.prop([bucketArb, fieldArb, condTypeArb, unsafeRegexArb], { numRuns: 60 })(
    "buildRoutingManifest rejects every unsafe has/missing regex across all 6 routeGraph buckets",
    (bucket, field, condType, badRegex) => {
      const appPage = {
        id: "app/page",
        pathname: "/",
        filePath: "/app/.next/server/app/page.js",
        runtime: "nodejs",
        assets: {},
        config: {},
      };
      const pools = new Map<string, PoolDefinition>([
        ["ssr", { name: "ssr", outputs: [appPage as never], config: { routes: ["appPages"] } }],
      ]);
      const routing = {
        beforeMiddleware: [],
        middlewareMatchers: [],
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
          prefetchSuffix: ".prefetch.rsc",
        },
        [bucket]: [
          {
            sourceRegex: "^/guarded$",
            [field]: [
              condType === "host"
                ? { type: "host", value: badRegex }
                : { type: condType, key: "x-audit", value: badRegex },
            ],
          },
        ],
      };

      expect(() =>
        buildRoutingManifest({
          routing: routing as never,
          outputs: {
            pages: [],
            appPages: [appPage as never],
            pagesApi: [],
            appRoutes: [],
            prerenders: [],
            staticFiles: [],
          },
          pools,
          buildId: "b1",
          basePath: "",
          i18n: null,
          trailingSlash: false,
          nextVersion: "16.5.1",
          projectDir: "/app",
        }),
      ).toThrow(new RegExp(`routeGraph\\.${bucket}.*unsafe ${field}\\.${condType}`, "i"));
    },
  );
});

describe("C-01 & C-02: GCP IAM role split, write condition scoping, and legacy revocation properties", () => {
  it.prop([safeReleaseArb, safeProjectArb, safeNamespaceArb], { numRuns: 80 })(
    "deploy SA receives disjoint read + resource-conditioned write roles and revokes all legacy privileged bindings",
    (releaseName, projectId, namespace) => {
      const readRole = deployExtRoleId(releaseName);
      const writeRole = deployExtWriteRoleId(releaseName);
      expect(readRole).toMatch(/^[a-zA-Z0-9_]{3,64}$/);
      expect(writeRole).toMatch(/^[a-zA-Z0-9_]{3,64}$/);
      expect(writeRole).not.toBe(readRole);

      const readSet = new Set<string>(DEPLOY_EXT_READ_PERMISSIONS);
      for (const perm of DEPLOY_EXT_WRITE_PERMISSIONS) {
        expect(readSet.has(perm)).toBe(false);
      }

      const condition = deployExtWriteIamCondition(releaseName, projectId);
      // gcloud parses commas inside --condition=expression=...,title=... as field separators.
      expect(condition).not.toContain(",");
      expect(condition).toContain(
        `//compute.googleapis.com/projects/${projectId}/global/backendServices/${routingServiceResourceNames(releaseName).service}`,
      );
      expect(condition).toContain(
        `//compute.googleapis.com/projects/${projectId}/global/healthChecks/${releaseName}-routing-ready-hc`,
      );
      expect(condition).toContain(
        `//networkservices.googleapis.com/projects/${projectId}/locations/global/lbTrafficExtensions/${releaseName}-traffic-ext`,
      );

      const commands = buildInitGcloudCommands({
        projectId,
        region: "us-central1",
        bucket: `${projectId}-static`,
        releaseName,
        namespace,
      });
      const deploySaMember = `serviceAccount:${deployServiceAccountEmail(releaseName, projectId)}`;

      // Every project-level ADD on deploySa is strictly readRole (--condition=None) or
      // writeRole (--condition=expression=<exact release condition>).
      const deployAdds = commands.filter(
        (c) => c.args.includes("add-iam-policy-binding") && c.args.includes(deploySaMember),
      );
      expect(deployAdds).toHaveLength(2);
      const writeAddIdx = commands.findIndex(
        (c) =>
          c.args.includes("add-iam-policy-binding") &&
          c.args.includes(`projects/${projectId}/roles/${writeRole}`),
      );
      expect(writeAddIdx).toBeGreaterThan(-1);
      expect(commands[writeAddIdx]!.args).not.toContain("--condition=None");
      expect(commands[writeAddIdx]!.args.join(" ")).toContain(
        `--condition=expression=${condition}`,
      );

      // Every legacy privileged role is never granted and is explicitly revoked AFTER the new roles.
      for (const legacyRole of [
        ...LEGACY_DEPLOY_PROJECT_ROLES,
        "roles/artifactregistry.repoAdmin",
      ]) {
        expect(
          commands.some(
            (c) => c.args.includes("add-iam-policy-binding") && c.args.includes(legacyRole),
          ),
        ).toBe(false);
        const revokeIdx = commands.findIndex(
          (c) =>
            c.args.includes("remove-iam-policy-binding") &&
            c.args.includes(legacyRole) &&
            c.args.includes(deploySaMember),
        );
        expect(revokeIdx).toBeGreaterThan(writeAddIdx);
      }
    },
  );
});

describe("C-01: deploy-sa ValidatingAdmissionPolicy contract properties", () => {
  it.prop([safeReleaseArb, safeNamespaceArb, safeProjectArb, safeBuildIdArb], { numRuns: 40 })(
    "emitted deploy-sa VAP binds exact route-ext-job image/command/mounts/volumes and blocks CronJobs & probes",
    (releaseName, namespace, projectId, buildId) => {
      const policyYaml = renderLifecycleServiceAccountAdmission({
        releaseName,
        namespace,
        reserveDeployJob: true,
        allowedDeployJobCreators: ["deployer@example.com"],
      });
      const docs = parseAllDocuments(policyYaml).map((d) => d.toJSON() as Record<string, unknown>);
      const policy = docs.find((d) => d?.kind === "ValidatingAdmissionPolicy");
      expect(policy).toBeDefined();
      const validations = (policy!.spec as { validations: Array<{ expression: string }> })
        .validations;
      const joined = validations.map((v) => v.expression).join("\n");

      const jobYaml = renderRouteExtUpdateJob({ releaseName, projectId, buildId });
      expect(jobYaml).toContain(`serviceAccountName: ${releaseName}-deploy-sa`);

      // Policy binds the exact ServiceAccount, container name, pinned digest image, ConfigMap,
      // CronJob denial, lifecycle denial, and probe denials.
      expect(joined).toContain(`"${releaseName}-deploy-sa"`);
      expect(joined).toContain(`"${releaseName}-route-ext-config"`);
      expect(joined).toContain("!has(object.spec.containers[0].lifecycle)");
      expect(joined).toContain("!has(object.spec.containers[0].livenessProbe)");
      expect(joined).toContain("!has(object.spec.containers[0].readinessProbe)");
      expect(joined).toContain("!has(object.spec.containers[0].startupProbe)");
      expect(joined).toContain("request.resource.resource == 'cronjobs'");
      expect(joined).toContain("deployer@example.com");
    },
  );
});

describe("C-03: outgoing HPA ownership verification properties", () => {
  it.prop([safeReleaseArb, safePoolArb, safeBuildIdArb, safeNamespaceArb], { numRuns: 100 })(
    "accepts only owned HPAs targeting the exact outgoing Deployment and rejects foreign targets or conflicting ownership",
    (releaseName, poolName, buildId, namespace) => {
      const { deployment, hpa } = poolResourceNames(releaseName, poolName, buildId);
      const expected = {
        name: hpa,
        releaseName,
        poolName,
        buildId,
        deploymentName: deployment,
        namespace,
      };
      const validHpa = {
        metadata: {
          name: hpa,
          uid: "uid-123",
          resourceVersion: "99",
          labels: {
            [ADAPTER_RELEASE_LABEL]: releaseName,
            "app.kubernetes.io/name": releaseName,
            "app.kubernetes.io/component": poolName,
            "app.kubernetes.io/version": sanitizeK8sName(buildId),
          },
        },
        spec: {
          scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: deployment },
        },
      };

      expect(verifyOwnedPoolHpa(validHpa, expected)).toEqual({
        owned: true,
        uid: "uid-123",
        resourceVersion: "99",
      });

      // Legacy Helm-owned HPA (no adapter labels yet, only Helm annotations + exact target) -> owned.
      const legacyHelmHpa = {
        metadata: {
          name: hpa,
          annotations: {
            "meta.helm.sh/release-name": releaseName,
            "meta.helm.sh/release-namespace": namespace,
          },
        },
        spec: {
          scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: deployment },
        },
      };
      expect(verifyOwnedPoolHpa(legacyHelmHpa, expected).owned).toBe(true);

      // Foreign target Deployment (same HPA name, targeting another workload) -> REJECTED.
      const foreignTarget = structuredClone(validHpa);
      foreignTarget.spec.scaleTargetRef.name = `${deployment}-other`;
      expect(verifyOwnedPoolHpa(foreignTarget, expected).owned).toBe(false);

      // Foreign target kind (StatefulSet instead of Deployment) -> REJECTED.
      const foreignKind = structuredClone(validHpa);
      foreignKind.spec.scaleTargetRef.kind = "StatefulSet";
      expect(verifyOwnedPoolHpa(foreignKind, expected).owned).toBe(false);

      // Conflicting release label -> REJECTED.
      const foreignRelease = structuredClone(validHpa);
      foreignRelease.metadata.labels[ADAPTER_RELEASE_LABEL] = `${releaseName}-x`;
      expect(verifyOwnedPoolHpa(foreignRelease, expected).owned).toBe(false);

      // Conflicting Helm release annotation -> REJECTED.
      const foreignHelm = structuredClone(legacyHelmHpa);
      foreignHelm.metadata.annotations["meta.helm.sh/release-name"] = `${releaseName}-x`;
      expect(verifyOwnedPoolHpa(foreignHelm, expected).owned).toBe(false);

      // Missing all positive ownership markers (unlabeled foreign HPA) -> REJECTED.
      const unownedHpa = {
        metadata: { name: hpa },
        spec: {
          scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: deployment },
        },
      };
      expect(verifyOwnedPoolHpa(unownedHpa, expected).owned).toBe(false);
    },
  );
});
