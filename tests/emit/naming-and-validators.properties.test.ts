import { fc, it } from "@fast-check/vitest";
import { expect } from "vitest";
import { assertDockerTagSafeBuildId, effectiveBuildId } from "../../src/build/config-loader.js";
import { validateScaling } from "../../src/cli/build-policy.js";
import { sanitizeForTerminal } from "../../src/cli/terminal.js";
import {
  canonicalCompositionPlanJson,
  fingerprintCompositionPlan,
  type CompositionPlan,
} from "../../src/composition-plan/index.js";
import { cutoverJobName, emitMetadataConfigMapName } from "../../src/emit/templates/cutover-job.js";
import { internalSecretName } from "../../src/emit/templates/internal-secret.js";
import { retentionName } from "../../src/emit/templates/retention.js";
import { routeExtJobName } from "../../src/emit/templates/route-ext-update-job.js";
import {
  assertSafeBuildId,
  assertSafeCidr,
  assertSafeImageReference,
  assertSafeImageRegistry,
  assertSafePoolName,
  assertSafeProjectId,
  assertSafeRegistryHost,
  assertSafeReleaseName,
  compositionPlanResourceName,
  escapeHelmActions,
  findBuildIdNameCollision,
  findBuildTopologyNameCollision,
  routingManifestSnapshotName,
} from "../../src/emit/templates/utils.js";
import { checkSupportedNextVersion, PINNED_NEXT_CANARY } from "../../src/next-runtime/version.js";
import { parseExpiryMarker } from "../../src/retention-expiry.js";
import { validateInventory } from "../../src/retention.js";

const releaseArb = fc.stringMatching(/^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/);
const poolArb = fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,20}[a-z0-9])?$/);
const projectIdArb = fc.stringMatching(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
const safeBuildIdArb = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,60}$/);
const DNS_1035_RE = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

it.prop(
  [
    releaseArb,
    fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9._-]{8,30}$/),
    fc.stringMatching(/^[a-z0-9]{1,8}$/),
    fc.stringMatching(/^[a-z0-9]{1,8}$/),
  ],
  {
    examples: [["a".repeat(40), "2026-12-20-build-", "1", "2"]],
  },
)(
  "every per-build K8s resource name fits DNS-1035 limits and distinguishes distinct build ids sharing a long prefix",
  (releaseName, sharedPrefix, suffixA, suffixB) => {
    fc.pre(suffixA !== suffixB);
    const buildA = `${sharedPrefix}${suffixA}`;
    const buildB = `${sharedPrefix}${suffixB}`;

    const derivators: Array<[string, (r: string, b: string) => string]> = [
      ["routingManifestSnapshotName", routingManifestSnapshotName],
      ["compositionPlanResourceName", compositionPlanResourceName],
      ["emitMetadataConfigMapName", emitMetadataConfigMapName],
      ["internalSecretName", internalSecretName],
      ["routeExtJobName", routeExtJobName],
      ["cutoverJobName", cutoverJobName],
      ["retentionName", retentionName],
    ];

    for (const [label, derive] of derivators) {
      const a = derive(releaseName, buildA);
      const b = derive(releaseName, buildB);
      expect(a, label).toMatch(DNS_1035_RE);
      expect(b, label).toMatch(DNS_1035_RE);
      expect(a, `${label} collided for ${releaseName} / ${buildA} vs ${buildB}`).not.toBe(b);
    }

    // Cutover job reserves room for -force inside the 63-char DNS-1035 limit.
    expect(`${cutoverJobName(releaseName, buildA)}-force`).toMatch(DNS_1035_RE);
    // Retention index name never collides with any build-specific retention name.
    expect(retentionName(releaseName)).toMatch(DNS_1035_RE);
    expect(retentionName(releaseName)).not.toBe(retentionName(releaseName, buildA));
  },
);

it.prop([
  releaseArb,
  fc.uniqueArray(poolArb, { minLength: 1, maxLength: 4 }),
  fc.uniqueArray(poolArb, { minLength: 1, maxLength: 4 }),
  safeBuildIdArb,
  safeBuildIdArb,
])(
  "findBuildTopologyNameCollision is symmetric and agrees with findBuildIdNameCollision when topologies match",
  (releaseName, poolsA, poolsB, buildA, buildB) => {
    const ab = findBuildTopologyNameCollision(
      releaseName,
      { buildId: buildA, pools: poolsA },
      { buildId: buildB, pools: poolsB },
    );
    const ba = findBuildTopologyNameCollision(
      releaseName,
      { buildId: buildB, pools: poolsB },
      { buildId: buildA, pools: poolsA },
    );
    expect(ab === null).toBe(ba === null);

    const sameTopo = findBuildTopologyNameCollision(
      releaseName,
      { buildId: buildA, pools: poolsA },
      { buildId: buildB, pools: poolsA },
    );
    const pairwise = findBuildIdNameCollision(releaseName, poolsA, buildA, buildB);
    expect(sameTopo === null).toBe(pairwise === null);
  },
);

it.prop([projectIdArb, releaseArb, poolArb, safeBuildIdArb], {
  examples: [
    ["my--project", "my--app", "my--pool", "v1"],
    ["my-project", "my--app", "default", "build_1"],
  ],
})(
  "any valid projectId, releaseName, poolName, and docker-safe buildId form valid OCI registry and image references",
  (projectId, releaseName, poolName, buildId) => {
    assertSafeProjectId(projectId);
    assertSafeReleaseName(releaseName);
    assertSafePoolName(poolName);
    assertSafeBuildId(buildId);
    assertDockerTagSafeBuildId(buildId);

    const registry = `us-central1-docker.pkg.dev/${projectId}/${releaseName}`;
    expect(() => assertSafeImageRegistry(registry)).not.toThrow();
    const image = `${registry}/nextjs-app-${poolName}:${buildId}`;
    expect(() => assertSafeImageReference(image)).not.toThrow();
  },
);

it.prop([fc.oneof(fc.constant(0), fc.integer({ min: 65536, max: 99999 }))], {
  examples: [[0], [65536], [99999]],
})(
  "registry host, image registry, and image reference validators reject out-of-range TCP ports",
  (port) => {
    expect(() => assertSafeRegistryHost(`localhost:${port}`)).toThrow();
    expect(() => assertSafeImageRegistry(`localhost:${port}/repo`)).toThrow();
    expect(() => assertSafeImageReference(`localhost:${port}/repo:v1`)).toThrow();
  },
);

it.prop([fc.string({ minLength: 1, maxLength: 120 }), fc.string({ minLength: 1, maxLength: 120 })])(
  "effectiveBuildId always produces a buildId passing both assertSafeBuildId and assertDockerTagSafeBuildId",
  (dplA, dplB) => {
    const a = effectiveBuildId("build-TfctsWXpff2fKS", dplA);
    const b = effectiveBuildId("build-TfctsWXpff2fKS", dplB);
    expect(() => assertSafeBuildId(a)).not.toThrow();
    expect(() => assertDockerTagSafeBuildId(a)).not.toThrow();
    if (dplA !== dplB) expect(a).not.toBe(b);
  },
);

const octet = fc.integer({ min: 0, max: 255 });
it.prop([fc.tuple(octet, octet, octet, octet), fc.integer({ min: -5, max: 140 }), fc.boolean()])(
  "assertSafeCidr accepts canonical IPv4 CIDRs iff prefix is in 0..32 and rejects leading zeros",
  ([a, b, c, d], prefix, leadingZero) => {
    const ip = `${a}.${b}.${c}.${d}`;
    const prefixStr = leadingZero ? `0${Math.abs(prefix)}` : String(prefix);
    const cidr = `${ip}/${prefixStr}`;
    const shouldPass = !leadingZero && prefix >= 0 && prefix <= 32;
    if (shouldPass) expect(() => assertSafeCidr(cidr)).not.toThrow();
    else expect(() => assertSafeCidr(cidr)).toThrow(/Invalid CIDR/);
  },
);

// Simulates Go text/template evaluating only our literal-brace escape actions `{{ "{{" }}`.
function evaluateGoTemplateLiteralBraces(rendered: string): string {
  let out = "";
  let i = 0;
  while (i < rendered.length) {
    if (rendered.startsWith("{{", i)) {
      const close = rendered.indexOf("}}", i + 2);
      if (close === -1) throw new Error("unclosed Go template action");
      const inner = rendered.slice(i + 2, close).trim();
      if (inner !== '"{{"') throw new Error(`unexpected Go template action: {{ ${inner} }}`);
      out += "{{";
      i = close + 2;
    } else {
      out += rendered[i]!;
      i++;
    }
  }
  return out;
}

it.prop([
  fc
    .array(fc.constantFrom("{", "}", " ", '"', "-", "a", "{{", "}}", "{{-"), { maxLength: 24 })
    .map((parts) => parts.join("")),
])(
  "escapeHelmActions neutralizes all Go template actions and round-trips losslessly through template evaluation",
  (input) => {
    const escaped = escapeHelmActions(input);
    expect(evaluateGoTemplateLiteralBraces(escaped)).toBe(input);
  },
);

function shuffleKeys(value: unknown, seed: number): unknown {
  if (Array.isArray(value)) return value.map((v, i) => shuffleKeys(v, seed + i + 1));
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const rotated = entries.map((_, i) => entries[(i + seed) % entries.length]!);
    if (seed % 2 === 1) rotated.reverse();
    const out: Record<string, unknown> = {};
    for (const [k, v] of rotated) out[k] = shuffleKeys(v, seed + 7);
    return out;
  }
  return value;
}

it.prop([fc.nat(1000), fc.nat(1000)])(
  "canonicalCompositionPlanJson and fingerprintCompositionPlan are invariant to nested object key order",
  (seedA, seedB) => {
    const basePlan = {
      apiVersion: "adapter-k8s.dev/v1alpha1",
      kind: "CompositionPlan",
      metadata: { releaseName: "app", namespace: "default", buildId: "v1" },
      nested: { z: 1, a: [true, { y: "hi", b: null }], m: { c: 3, d: 4 } },
    } as unknown as CompositionPlan;

    const a = shuffleKeys(basePlan, seedA) as CompositionPlan;
    const b = shuffleKeys(basePlan, seedB) as CompositionPlan;
    expect(canonicalCompositionPlanJson(a)).toBe(canonicalCompositionPlanJson(b));
    expect(fingerprintCompositionPlan(a)).toBe(fingerprintCompositionPlan(b));
  },
);

it.prop([
  fc.integer({ min: 0, max: 25 }),
  fc.integer({ min: 0, max: 20 }),
  fc.integer({ min: 0, max: 30 }),
  fc.option(fc.constantFrom("canary.1", "canary.97", "rc.1"), { nil: undefined }),
  fc.option(fc.stringMatching(/^[a-z0-9]{1,6}$/), { nil: undefined }),
])(
  "checkSupportedNextVersion enforces the >=16.3.8 <17.0.0 floor and pinned canary contract",
  (major, minor, patch, pre, meta) => {
    const version = `${major}.${minor}.${patch}${pre ? `-${pre}` : ""}${meta ? `+${meta}` : ""}`;
    const result = checkSupportedNextVersion(version);
    if (version === PINNED_NEXT_CANARY) {
      expect(result).toEqual({ supported: true, prerelease: true });
      return;
    }
    if (pre !== undefined || major !== 16 || minor < 3 || (minor === 3 && patch < 8)) {
      expect(result.supported).toBe(false);
      return;
    }
    expect(result.supported).toBe(true);
    if (result.supported) {
      expect(result.prerelease).toBe(false);
      const isUntested = minor > 3 && `${major}.${minor}.${patch}` !== "16.5.1";
      expect(Boolean(result.warning)).toBe(isUntested);
    }
  },
);

it.prop([fc.string({ unit: "binary", maxLength: 64 })])(
  "sanitizeForTerminal strips all C0/C1 control characters except tab and newline and is idempotent",
  (input) => {
    const clean = sanitizeForTerminal(input);
    // eslint-disable-next-line no-control-regex
    expect(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/.test(clean)).toBe(false);
    expect(sanitizeForTerminal(clean)).toBe(clean);
  },
);

it.prop([safeBuildIdArb, fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER })])(
  "parseExpiryMarker round-trips valid markers and rejects invalid expiresAt",
  (buildId, expiresAt) => {
    expect(parseExpiryMarker(JSON.stringify({ buildId, expiresAt }))).toEqual({
      buildId,
      expiresAt,
    });
    expect(parseExpiryMarker(JSON.stringify({ buildId, expiresAt: 0 }))).toBeUndefined();
    expect(parseExpiryMarker(JSON.stringify({ buildId, expiresAt: -1 }))).toBeUndefined();
    expect(parseExpiryMarker(JSON.stringify({ buildId, expiresAt: 1.5 }))).toBeUndefined();
  },
);

it.prop([
  safeBuildIdArb,
  poolArb,
  fc.integer({ min: 1, max: 3600 }),
  fc.integer({ min: 0, max: 5000 }),
  fc.integer({ min: 0, max: 5000 }),
  fc.integer({ min: 1, max: 10000 }),
])(
  "validateInventory and validateScaling enforce bounds consistently",
  (buildId, pool, gracePeriodSeconds, min, max, targetCPU) => {
    expect(() =>
      validateInventory({
        buildId,
        deploymentId: "dpl_1",
        defaultPool: pool,
        pools: [pool],
        gracePeriodSeconds,
        assets: ["/_next/static/immutable/chunk.js"],
        actions: ["a".repeat(40)],
      }),
    ).not.toThrow();

    if (min <= max && max >= 1) {
      expect(validateScaling({ [pool]: { min, max, targetCPU } }, [pool])).toEqual({
        [pool]: { min, max, targetCPU },
      });
    } else {
      expect(() => validateScaling({ [pool]: { min, max, targetCPU } }, [pool])).toThrow();
    }
  },
);
