// src/emit/templates/utils.ts
import { createHash } from "node:crypto";
import { isIP } from "node:net";

/** Default release namespace when infrastructure.json does not declare one. */
export const K8S_NAMESPACE = "default";

/** Exact adapter ownership boundary for release-scoped Kubernetes resources. */
export const ADAPTER_RELEASE_LABEL = "adapter-k8s.dev/release";

/** Resolve and validate the release namespace at each cluster/YAML consumption boundary. */
export function resolveK8sNamespace(namespace?: unknown): string {
  const resolved = namespace ?? K8S_NAMESPACE;
  assertSafeNamespace(resolved);
  return resolved;
}

export function sanitizeK8sName(name: string, suffix = ""): string {
  // Lowercase, replace non-alphanumeric with hyphens
  let sanitized = name.toLowerCase().replace(/[^a-z0-9]/g, "-");
  // Ensure it starts with a letter (prepend BEFORE truncation so the prefix survives)
  if (!/^[a-z]/.test(sanitized)) {
    sanitized = `b-${sanitized}`;
  }
  // Truncate to 63 characters (DNS-1035/1123 limit) FIRST — otherwise stripping
  // trailing hyphens before truncating lets the slice reintroduce one. When the
  // caller appends a fixed suffix (-hpa, -hcp), reserve room for it INSIDE the
  // limit: truncating to 63 and appending after would emit a 67-char name that
  // the API server rejects. Two names that differ only past the reserved
  // boundary collide — see the build-id duplicate-sanitized-name guard in
  // adapter.ts, which is what makes such collisions fail loudly instead.
  sanitized = sanitized.slice(0, 63 - suffix.length);
  // Strip leading/trailing hyphens so the name starts and ends alphanumeric.
  // The leading `b-` guarantees a surviving leading letter, so this never empties the string.
  sanitized = sanitized.replace(/^-+/, "").replace(/-+$/, "");
  return sanitized + suffix;
}

/**
 * The per-build retained routing-manifest snapshot ConfigMap name (see
 * routing-manifest-configmap.ts, which re-exports this — it lives here so the
 * build-id collision helper below can use it without an import cycle).
 *
 * Naming: a 40-char release plus the old fixed `-routing-manifest-` infix left ~5
 * build-id chars before the 63-char truncation — date-style build ids collided, and
 * rollback would mount the WRONG build's manifest. The short `-rm-` infix keeps the
 * name readable, and an 8-hex-char SHA-256 digest of the FULL build id is appended
 * as a sanitizeK8sName suffix, which is reserved INSIDE the 63-char cap — truncation
 * can eat the readable build-id portion but never the digest, so distinct build ids
 * always yield distinct snapshot names (same scheme as routeExtJobName).
 */
export function routingManifestSnapshotName(releaseName: string, buildId: string): string {
  const digest = createHash("sha256").update(buildId).digest("hex").slice(0, 8);
  return sanitizeK8sName(`${releaseName}-rm-${buildId}`, `-${digest}`);
}

export function compositionPlanResourceName(releaseName: string, buildId: string): string {
  // Same 8-hex digest suffix scheme as routingManifestSnapshotName: a 40-char release plus
  // `-composition-` leaves only 10 chars before the 63-char cap, so without a digest distinct
  // build ids sharing a prefix (e.g. date-prefixed CI builds) would truncate to the same name.
  const digest = createHash("sha256").update(buildId).digest("hex").slice(0, 8);
  return sanitizeK8sName(`${releaseName}-composition-${buildId}`, `-${digest}`);
}

/**
 * The per-pool, per-build sanitized resource names EXACTLY as the templates render
 * them: the versioned Deployment (deployment.ts) and its same-named Service
 * (service.ts), the `-hpa` variant (hpa.ts) and the `-hcp` variant (service.ts) —
 * the suffix variants reserve their suffix INSIDE the 63-char cap, so their
 * truncation boundary sits at 59, four chars EARLIER than the base name. The CLI
 * must derive HPA/HCP names through this helper, never by concatenating "-hpa" /
 * "-hcp" onto the already-63-truncated deployment name: past the 59-char boundary
 * the two diverge (and the concatenation is an invalid 64-67-char name), so
 * rollback missed the retained HPA and deploy's scale-down failed to delete the
 * real one — the autoscaler then rescaled the parked previous build.
 */
export interface PoolResourceNames {
  /** Versioned Deployment AND versioned Service (they share this name). */
  deployment: string;
  hpa: string;
  hcp: string;
}

export interface StablePoolResourceNames {
  service: string;
  pdb: string;
  hcp: string;
  bcp: string;
}

export interface RoutingServiceResourceNames {
  /** Stable routing-service Deployment, Service, and NetworkPolicy name. */
  deployment: string;
  service: string;
  hpa: string;
  pdb: string;
  networkPolicy: string;
  envoyExtensionPolicy: string;
}

/** Single source of truth for every routing-service resource name across templates and CLI. */
export function routingServiceResourceNames(releaseName: string): RoutingServiceResourceNames {
  assertSafeReleaseName(releaseName);
  const base = sanitizeK8sName(`${releaseName}-routing-service`);
  return {
    deployment: base,
    service: base,
    hpa: sanitizeK8sName(`${releaseName}-routing-service`, "-hpa"),
    pdb: sanitizeK8sName(`${releaseName}-routing-service`, "-pdb"),
    networkPolicy: base,
    envoyExtensionPolicy: sanitizeK8sName(`${releaseName}-routing-extproc`),
  };
}

/** Stable per-pool objects emitted together by renderActiveService. */
export function stablePoolResourceNames(
  releaseName: string,
  poolName: string,
): StablePoolResourceNames {
  assertSafeReleaseName(releaseName);
  assertSafePoolName(poolName);
  const base = `${releaseName}-${poolName}`;
  return {
    service: sanitizeK8sName(base),
    pdb: sanitizeK8sName(base, "-pdb"),
    bcp: sanitizeK8sName(base, "-bcp"),
    hcp: sanitizeK8sName(base, "-hcp"),
  };
}

export function poolResourceNames(
  releaseName: string,
  poolName: string,
  buildId: string,
): PoolResourceNames {
  const base = `${releaseName}-${poolName}-${buildId}`;
  return {
    deployment: sanitizeK8sName(base),
    hpa: sanitizeK8sName(base, "-hpa"),
    hcp: sanitizeK8sName(base, "-hcp"),
  };
}

/**
 * Every sanitized, truncation-prone K8s resource name a build stamps for the given
 * pools: per-pool versioned Deployment/Service names (deployment.ts / service.ts),
 * their `-hpa` (hpa.ts) and `-hcp` (service.ts) suffix variants — which truncate at
 * 59, four chars EARLIER than the base name — and the routing-manifest snapshot
 * ConfigMap. Single source of truth for the composed-name set: compare COMPOSED
 * names, not the bare build id, because `${release}-${pool}-` can consume the
 * entire 63-char budget and truncate the build id away entirely.
 */
export function composedBuildResourceNames(
  releaseName: string,
  poolNames: string[],
  buildId: string,
): string[] {
  const names: string[] = [];
  for (const poolName of poolNames) {
    const { deployment, hpa, hcp } = poolResourceNames(releaseName, poolName, buildId);
    names.push(deployment, hpa, hcp);
  }
  names.push(routingManifestSnapshotName(releaseName, buildId));
  return names;
}

/**
 * N62. The FULL set of truncation-prone names the chart emits for a set of build ids,
 * bucketed by the kind whose namespace they share. K8s name uniqueness is per kind, so
 * the comparison must be too — an earlier flat cross-kind set false-positived on build
 * ids like "foo" vs "foo-hpa" (build "foo"'s HPA shares a NAME with build "foo-hpa"'s
 * Deployment, but a Deployment and an HPA with the same name coexist fine).
 *
 * Two DIFFERENT collision classes live in these buckets, and the guard has to catch both:
 *
 *  1. current-build-vs-previous-build, per pool (the original blue/green concern): a
 *     shared same-kind name means the new Deployment/Service/HPA/HealthCheckPolicy
 *     adopts or shadows the serving one mid-cutover.
 *  2. CROSS-POOL, within a SINGLE build (N62): a pool named `<otherPool>-<buildId>`
 *     makes pool `<otherPool>`'s VERSIONED name equal pool `<otherPool>-<buildId>`'s
 *     STABLE (active) name. Verified: pools `api` + `api-v2` with buildId `v2` both
 *     render a Service (and a HealthCheckPolicy) named `nextjs-api-v2` — one selector
 *     pinned to `version: v2`, the other `{{ .Values.activeBuildId }}`. helm emits both
 *     silently and last-writer-wins, so pool `api-v2`'s HTTPRoute backendRef can resolve
 *     to pool `api`'s pods and the cutover patch flips the wrong object's selector. The
 *     old guard compared only current-vs-previous per pool, so it never looked at a
 *     versioned name against another pool's stable name.
 *
 * The `${releaseName}-routing-service` names are in the buckets for the same reason: a
 * pool named `routing` with buildId `service` renders a versioned Deployment/Service
 * named exactly like the routing tier's (config.ts only reserves the literal pool name
 * "routing-service", which does not cover that composition).
 *
 * Returns the first same-kind colliding name plus its kind (for the error message), or
 * null when every name is distinct. Build ids are NOT de-duplicated: passing the same id
 * twice is itself a collision (two builds that sanitize identically), which is what the
 * build-time guard in adapter.ts relies on.
 */
export function findEmittedNameCollision(
  releaseName: string,
  poolNames: string[],
  buildIds: string[],
): { kind: string; name: string } | null {
  // Bucket => every name the chart stamps in that kind's namespace, in emission order.
  const buckets: Array<[string, string[]]> = [];

  const deploymentish: string[] = [];
  const hpas: string[] = [];
  const hcps: string[] = [];
  for (const buildId of buildIds) {
    for (const pool of poolNames) {
      const { deployment, hpa, hcp } = poolResourceNames(releaseName, pool, buildId);
      deploymentish.push(deployment);
      hpas.push(hpa);
      hcps.push(hcp);
    }
  }
  // Stable per-pool names (renderActiveService) — one per pool, no build id.
  for (const pool of poolNames) {
    deploymentish.push(sanitizeK8sName(`${releaseName}-${pool}`));
    hcps.push(sanitizeK8sName(`${releaseName}-${pool}`, "-hcp"));
  }
  // The routing tier (routing-service-deployment.ts / -service.ts / -hpa.ts).
  const routingNames = routingServiceResourceNames(releaseName);
  deploymentish.push(routingNames.deployment);
  hpas.push(routingNames.hpa);

  buckets.push(["Deployment/Service", deploymentish]);
  buckets.push(["HorizontalPodAutoscaler", hpas]);
  buckets.push(["HealthCheckPolicy", hcps]);
  // Snapshot names embed an 8-hex digest of the FULL build id, so distinct build
  // ids can't realistically collide here — kept for completeness (the digest IS
  // truncation-proof, but the guard should not silently assume that).
  buckets.push([
    "ConfigMap",
    buildIds.flatMap((buildId) => [
      routingManifestSnapshotName(releaseName, buildId),
      compositionPlanResourceName(releaseName, buildId),
    ]),
  ]);

  for (const [kind, names] of buckets) {
    const seen = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) return { kind, name };
      seen.add(name);
    }
  }
  return null;
}

/**
 * Deploy-time collision guard for two builds whose pool sets may differ.
 *
 * `findBuildIdNameCollision` deliberately projects both build ids over one pool list, which is
 * correct at build time but invents `<previousBuild>-<newPool>` resources after a pool rename.
 * That can false-positive on truncation while also missing a collision between differently named
 * pools that really do coexist during blue/green. This variant enumerates only the resources each
 * build actually emitted, plus the stable per-pool Services shared by their union.
 */
export function findBuildTopologyNameCollision(
  releaseName: string,
  current: { buildId: string; pools: string[] },
  previous: { buildId: string; pools: string[] },
): { kind: string; name: string } | null {
  const deploymentish: string[] = [];
  const hpas: string[] = [];
  const hcps: string[] = [];

  for (const build of [current, previous]) {
    for (const pool of build.pools) {
      const names = poolResourceNames(releaseName, pool, build.buildId);
      deploymentish.push(names.deployment);
      hpas.push(names.hpa);
      hcps.push(names.hcp);
    }
  }
  // A common pool has one shared stable Service/HCP, not one per build.
  for (const pool of new Set([...current.pools, ...previous.pools])) {
    deploymentish.push(sanitizeK8sName(`${releaseName}-${pool}`));
    hcps.push(sanitizeK8sName(`${releaseName}-${pool}`, "-hcp"));
  }
  const routingNames = routingServiceResourceNames(releaseName);
  deploymentish.push(routingNames.deployment);
  hpas.push(routingNames.hpa);

  const buckets: Array<[string, string[]]> = [
    ["Deployment/Service", deploymentish],
    ["HorizontalPodAutoscaler", hpas],
    ["HealthCheckPolicy", hcps],
    [
      "ConfigMap",
      [
        routingManifestSnapshotName(releaseName, current.buildId),
        routingManifestSnapshotName(releaseName, previous.buildId),
        compositionPlanResourceName(releaseName, current.buildId),
        compositionPlanResourceName(releaseName, previous.buildId),
      ],
    ],
  ];
  for (const [kind, names] of buckets) {
    const seen = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) return { kind, name };
      seen.add(name);
    }
  }
  return null;
}

/**
 * Blue/green pairwise wrapper over {@link findEmittedNameCollision} — kept as the entry
 * point the build-time guard (adapter.ts) and the deploy-time guard (deploy.ts) call so
 * both sides agree on the same name set.
 */
export function findBuildIdNameCollision(
  releaseName: string,
  poolNames: string[],
  currentBuildId: string,
  previousBuildId: string,
): { kind: string; name: string } | null {
  return findEmittedNameCollision(releaseName, poolNames, [currentBuildId, previousBuildId]);
}

// Values below are spliced into shell scripts, `helm --set` assignments, K8s resource
// names, and YAML that runs under privileged Workload-Identity service accounts. Guard
// against injection / invalid-name errors at the boundary — never interpolate raw.
//
// releaseName is capped at 40 chars. Derived resource names must each fit their
// own limits. In particular, defaultGkeClusterName reserves room for the suffix.
// Edge hyphens are rejected — the templates embed releaseName at the start of DNS-1123
// resource names, where a leading/trailing hyphen renders an invalid name.
// S17: the charset legitimately admits YAML 1.1 booleans (`on`, `no`, `y`) and all-numeric
// names, which the API server then refuses to unmarshal into map[string]string
// ("cannot unmarshal bool into … metadata.labels"). N61 quoted the POOL name at every label
// and selector for exactly this reason but left the release name bare; every template now
// quotes it too, which is the fix that also covers names added later.
// Must start with a lowercase letter `[a-z]` so `${releaseName}-...` is valid everywhere it
// lands — Kubernetes Services (DNS-1035), GCP global resources (RFC-1035), and Helm names.
const RELEASE_NAME_RE = /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/;
const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const GCP_RESOURCE_NAME_RE = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const GKE_CLUSTER_NAME_RE = /^[a-z](?:[-a-z0-9]{0,38}[a-z0-9])?$/;
// OCI path component per distribution-spec (`[a-z0-9]+((.|_|__|-+)[a-z0-9]+)*`): allows
// consecutive hyphens (valid in GCP projectIds, releaseNames, poolNames, and punycode hosts)
// and double underscores while still rejecting `..` and edge separators.
const OCI_SEGMENT = "[a-z0-9]+(?:(?:\\.|_|__|-+)[a-z0-9]+)*";
const REGISTRY_HOST_RE = new RegExp(`^${OCI_SEGMENT}(?::([1-9][0-9]{0,4}))?$`);
const VPC_NETWORK_PATH_RE =
  /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/global\/networks\/[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const CUSTOM_IAM_ROLE_ID_RE = /^[A-Za-z0-9_.]{3,64}$/;
const REGION_RE = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// DNS-1123 hostname, optionally with a single left-most wildcard label (`*.example.com`).
// Lowercase only, no whitespace/quotes — safe to embed in a quoted YAML scalar.
const HOSTNAME_RE =
  /^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
// OCI registry/repository prefix (no tag — the tag is the build id, applied separately).
// Lowercase alnum with OCI separators and `/` path segments. The FIRST segment may carry a
// `:port` (1..65535) — standard OCI host syntax (localhost:5511/x, registry.lan:5000/x).
const IMAGE_REGISTRY_RE = new RegExp(
  `^${OCI_SEGMENT}(?::([1-9][0-9]{0,4}))?(?:\\/${OCI_SEGMENT})*$`,
);
// Next.js build ids (default or from `generateBuildId()` — commonly a git ref in CI).
// Excludes helm `--set` metacharacters (`,` `\`) and YAML/template breakouts (`"` `'` `{`).
// Exported for non-throwing call sites (type guards such as cli/state.ts's isAdapterState)
// that need the same charset without the assert's error path.
export const BUILD_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const NAMESPACE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_1035_LABEL_RE = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const QUALIFIED_NAME_PART_RE = /^[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
// GCS bucket naming rules (https://cloud.google.com/storage/docs/buckets#naming).
const BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;

export function assertSafeReleaseName(releaseName: string): void {
  if (typeof releaseName !== "string" || !RELEASE_NAME_RE.test(releaseName)) {
    throw new Error(
      `Invalid releaseName ${JSON.stringify(releaseName)}: must match ${RELEASE_NAME_RE} ` +
        `(lowercase letters, digits, and hyphens only, max 40 chars, ` +
        `must start with a letter and end with a letter or digit).`,
    );
  }
}

export function assertSafeHostname(hostname: string): void {
  if (typeof hostname !== "string" || hostname.length > 253 || !HOSTNAME_RE.test(hostname)) {
    throw new Error(
      `Invalid hostname ${JSON.stringify(hostname)}: must be a DNS-1123 hostname ` +
        `(optionally wildcard-prefixed like "*.example.com").`,
    );
  }
}

/**
 * adapter.ts's hardcoded placeholder for "no container registry configured at build time"
 * (`infra.containerRegistry ?? process.env.IMAGE_REGISTRY ?? "REGISTRY"`) — deploy always
 * replaces it with `--set global.image.registry=…`. It is a literal in our own source, not
 * operator input, and it is deliberately NOT a valid registry path, so the consumption-point
 * guards exempt it by identity rather than loosening IMAGE_REGISTRY_RE to admit uppercase.
 */
export const UNCONFIGURED_IMAGE_REGISTRY = "REGISTRY";

function isValidOptionalPort(portText: string | undefined): boolean {
  if (portText === undefined) return true;
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function assertSafeImageRegistry(registry: string): void {
  const match =
    typeof registry === "string" && registry.length <= 255
      ? IMAGE_REGISTRY_RE.exec(registry)
      : null;
  if (!match || !isValidOptionalPort(match[1])) {
    throw new Error(
      `Invalid image registry ${JSON.stringify(registry)}: must be a lowercase registry/repository ` +
        `path (e.g. "us-central1-docker.pkg.dev/my-project/nextjs"), no tag or scheme.`,
    );
  }
}

// A COMPLETE OCI image reference for a direct Deployment render:
// `<registry>/<repo>[:tag][@sha256:…]`. Deliberately excludes the `"`/`\`/whitespace that
// could break the scalar, and any scheme.
// A port must precede a slash. Otherwise a numeric tag on a bare image can be
// misread as a port, bypassing the tag length limit or permitting two tags.
const IMAGE_REFERENCE_RE = new RegExp(
  `^${OCI_SEGMENT}(?::([1-9][0-9]{0,4})(?=\\/))?(?:\\/${OCI_SEGMENT})*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`,
);

export function assertSafeImageReference(image: string): void {
  const match =
    typeof image === "string" && image.length <= 512 ? IMAGE_REFERENCE_RE.exec(image) : null;
  if (!match || !isValidOptionalPort(match[1])) {
    throw new Error(
      `Invalid image reference ${JSON.stringify(image)}: must be a plain OCI reference ` +
        `(e.g. "us-central1-docker.pkg.dev/p/r/nextjs-app-ssr:build1" or the same with ` +
        `"@sha256:<64 hex>"), with no scheme, quotes, or whitespace.`,
    );
  }
}

export function assertSafeBuildId(buildId: string): void {
  if (typeof buildId !== "string" || !BUILD_ID_RE.test(buildId)) {
    throw new Error(
      `Invalid buildId ${JSON.stringify(buildId)}: must match ${BUILD_ID_RE} ` +
        `(letters, digits, ".", "_", "-" only, max 128 chars). ` +
        `If you set generateBuildId() in next.config, restrict its output to this charset.`,
    );
  }
}

export function assertSafeNamespace(namespace: unknown): asserts namespace is string {
  if (typeof namespace !== "string" || !NAMESPACE_RE.test(namespace)) {
    throw new Error(
      `Invalid namespace ${JSON.stringify(namespace)}: must be a DNS-1123 label ` +
        `(lowercase letters, digits, and hyphens only, max 63 chars, and must start ` +
        `and end with a letter or digit).`,
    );
  }
}

/** Kubernetes Service names remain DNS-1035 labels on the supported cluster floor. */
export function assertSafeServiceName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !DNS_1035_LABEL_RE.test(name)) {
    throw new Error(
      `Invalid Service name ${JSON.stringify(name)}: must be a DNS-1035 label ` +
        `(lowercase letter first, lowercase letters, digits, and hyphens only, max 63 chars).`,
    );
  }
}

/** Kubernetes metadata.name for resources that use the DNS-1123 subdomain rule. */
export function assertSafeKubernetesObjectName(
  name: unknown,
  field = "Kubernetes object name",
): asserts name is string {
  if (
    typeof name !== "string" ||
    name.length > 253 ||
    !name.split(".").every((label) => NAMESPACE_RE.test(label))
  ) {
    throw new Error(
      `Invalid ${field} ${JSON.stringify(name)}: must be a DNS-1123 subdomain ` +
        `(lowercase letters, digits, "-" or ".", max 253 chars, starting and ending ` +
        `with a letter or digit).`,
    );
  }
}

/** Validate Kubernetes qualified names used as annotation keys. */
export function assertSafeAnnotationName(name: unknown): asserts name is string {
  if (typeof name !== "string") {
    throw new Error(`Invalid annotation name ${JSON.stringify(name)}: expected a string.`);
  }
  const slash = name.indexOf("/");
  if (slash !== name.lastIndexOf("/")) {
    throw new Error(`Invalid annotation name ${JSON.stringify(name)}: too many "/" separators.`);
  }
  const prefix = slash === -1 ? undefined : name.slice(0, slash);
  const part = slash === -1 ? name : name.slice(slash + 1);
  const prefixValid =
    prefix === undefined ||
    (prefix.length <= 253 &&
      prefix.length > 0 &&
      prefix.split(".").every((label) => NAMESPACE_RE.test(label)));
  if (!prefixValid || !QUALIFIED_NAME_PART_RE.test(part)) {
    throw new Error(
      `Invalid annotation name ${JSON.stringify(name)}: expected a Kubernetes qualified name.`,
    );
  }
}

/** Validate a Kubernetes label value (empty or <=63 chars, alphanumeric ends, [-A-Za-z0-9_.]). */
export function assertSafeLabelValue(
  value: unknown,
  field = "label value",
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > 63 ||
    (value.length > 0 && !/^[A-Za-z0-9](?:[-A-Za-z0-9_.]*[A-Za-z0-9])?$/.test(value))
  ) {
    throw new Error(
      `Invalid ${field} ${JSON.stringify(value)}: expected a Kubernetes label value.`,
    );
  }
}

/** Parse an IPv4/IPv6 CIDR and enforce canonical non-leading-zero prefix bounds. */
export function assertSafeCidr(cidr: unknown, where = "CIDR"): asserts cidr is string {
  if (typeof cidr !== "string" || cidr.includes("%")) {
    throw new Error(`Invalid ${where} ${JSON.stringify(cidr)}: expected an IPv4 or IPv6 CIDR.`);
  }
  const match = /^(.+)\/(0|[1-9][0-9]{0,2})$/.exec(cidr);
  const family = match ? isIP(match[1]!) : 0;
  const prefix = match ? Number(match[2]) : -1;
  const maxPrefix = family === 4 ? 32 : family === 6 ? 128 : -1;
  if (family === 0 || !Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
    throw new Error(`Invalid ${where} ${JSON.stringify(cidr)}: expected an IPv4 or IPv6 CIDR.`);
  }
}

// A route/output pathname is spliced into a DOUBLE-QUOTED YAML scalar in the
// generated HTTPRoute (`path: { value: "<prefix>" }`, gateway.ts). A `"` breaks out
// of the scalar (chart-YAML injection), a `\` is an invalid YAML escape, and a
// control character silently folds. Reject at manifest time — the earliest point
// all pathnames pass through — rather than at each sink.
export function assertSafePathname(pathname: string): void {
  if (typeof pathname !== "string") {
    throw new Error(`Unsafe pathname ${JSON.stringify(pathname)}: expected a string.`);
  }
  // eslint-disable-next-line no-control-regex
  if (/["\\\x00-\x1f\x7f]/.test(pathname)) {
    throw new Error(
      `Unsafe pathname ${JSON.stringify(pathname)}: route pathnames must not contain ` +
        `double quotes, backslashes, or control characters (they are interpolated into ` +
        `quoted YAML in the generated HTTPRoute). Rename the offending route/file.`,
    );
  }
}

// N67. Values read back out of an operator-mutable `extension-chains.json` and spliced
// into DOUBLE-QUOTED YAML scalars in route-extension.yaml — the file a privileged
// Workload Identity then hands to `gcloud service-extensions … import`. The CEL
// expression beside them got a carefully documented single-quote treatment; these got
// nothing. Reject rather than escape (same call as assertSafePathname): a `"` breaks out
// of the scalar, a `\` is an invalid YAML escape unless it starts a real escape sequence,
// and a control character folds silently.
/**
 * S5 (SECURITY). Neutralize Helm template actions in OPAQUE data spliced into a chart file.
 *
 * Everything under a chart's `templates/` directory is evaluated by Helm's Go template engine
 * BEFORE the YAML is parsed. The routing manifest and the Valkey AUTH string are opaque
 * payloads — derived from the app's own `next.config` (headers/rewrites/redirects/matchers) and
 * from gcloud output — that are embedded verbatim into `templates/*.yaml`, and `JSON.stringify`
 * does not touch braces. So a `next.config` response-header value of
 * `{{ index (lookup "v1" "Secret" "ns" "name").data "token" }}` was EXECUTED at
 * `helm upgrade` time with the deployer's credentials, and the looked-up secret was then
 * served as a response header by handler.ts/dispatch.ts. Verified against real helm: a value of
 * `{{ mul 7 6 }}` rendered as `42`.
 *
 * `{{ "{{" }}` is Helm's own idiom for a literal `{{`, so the rendered output is byte-identical
 * to the intended text — the escape is invisible in the deployed object and cannot corrupt a
 * value that legitimately contains braces (a CSS-in-JS header, a templated CSP).
 *
 * Escaping rather than rejecting is deliberate: `{{` in an app's config is legal and the
 * adapter must not fail a build over it. The structural alternative — moving opaque payloads
 * out of `templates/` and pulling them in with `.Files.Get` (which returns raw, unevaluated
 * text) — is the belt-and-braces version and would also remove the sequence from the chart
 * source entirely; this escape is the fix that needs no chart-layout change.
 */
export function escapeHelmActions(value: string): string {
  return value.includes("{{") ? value.split("{{").join('{{ "{{" }}') : value;
}

/**
 * GitOps PR2 keep-at-birth (design §4.2). Under `cutover.mode: job` every PER-BUILD
 * resource (pool Deployments, HPAs, versioned Services) must carry all three engines'
 * prune-protection annotations FROM ITS OWN BUNDLE ONWARD: when the next bundle replaces
 * this one wholesale, the reconciler's sync would otherwise prune the build that is
 * serving 100% of traffic (the sync happens BEFORE the cutover Job repoints selectors —
 * zero endpoints, site down, Job never reached). The three are different engines'
 * semantics and all are required:
 *   - `helm.sh/resource-policy: keep`                — Helm / Flux helm-controller;
 *   - `argocd.argoproj.io/sync-options: Prune=false` — Argo CD (ignores Helm's keep);
 *   - `kustomize.toolkit.fluxcd.io/prune: disabled`  — Flux Kustomization over raw
 *     manifests.
 * Rendered inside a Helm `if` on `.Values.cutover.mode` so charts under `mode: none`
 * stay byte-identical to before this existed. The `and .Values.cutover` nil-guard is
 * required: Helm evaluates `.Values.cutover.mode` to decide the `if`, and nil-pointers
 * when `cutover` is absent (isolated `helm template` of one file, hand-rolled values).
 * The cutover Job owns GC of the parked superseded builds exactly as deploy's E5/E6
 * do — "never deleted by sync" is not "never deleted".
 *
 * `indent` is the column of the `metadata:` children (i.e. the annotation keys land at
 * `indent + "  "`). The returned block is "" under a chart with no gate, ends with "\n",
 * and includes the `annotations:` key itself — callers with an EXISTING annotations block
 * must use keepAtBirthAnnotationEntries instead.
 */
export function renderKeepAtBirthAnnotations(indent: string): string {
  return (
    `${indent}{{- if and .Values.cutover (eq .Values.cutover.mode "job") }}\n` +
    `${indent}annotations:\n` +
    keepAtBirthAnnotationEntries(`${indent}  `) +
    `${indent}{{- end }}\n`
  );
}

/** The three keep-at-birth entries alone, for templates that already render `annotations:`. */
export function keepAtBirthAnnotationEntries(indent: string): string {
  return (
    `${indent}helm.sh/resource-policy: keep\n` +
    `${indent}argocd.argoproj.io/sync-options: Prune=false\n` +
    `${indent}kustomize.toolkit.fluxcd.io/prune: disabled\n`
  );
}

/**
 * Argo/Flux prune protection for resources that already carry Helm `keep` on every
 * path (dispatch Secrets, routing-manifest snapshots, composition-plan ConfigMaps,
 * ExternalSecrets). Imperative `helm upgrade` honors `keep`; Argo does not. Gate the
 * reconciler annotations on `cutover.mode: job` so mode-none charts stay byte-identical
 * except for the Helm keep they already had. Nil-guard `.Values.cutover` — see
 * renderKeepAtBirthAnnotations.
 */
export function renderJobModeReconcilerKeepEntries(indent: string): string {
  return (
    `${indent}{{- if and .Values.cutover (eq .Values.cutover.mode "job") }}\n` +
    `${indent}argocd.argoproj.io/sync-options: Prune=false\n` +
    `${indent}kustomize.toolkit.fluxcd.io/prune: disabled\n` +
    `${indent}{{- end }}\n`
  );
}

/**
 * S29 (SECURITY). The CEL match condition goes into a SINGLE-quoted YAML scalar (a
 * double-quoted one cannot carry CEL's `\'` escape), so its unsafe set differs from
 * assertSafeYamlScalar's: a single quote is legal (it round-trips as `''`), but a control
 * character folds inside the scalar and a backslash-newline pair can end it. Reject rather
 * than escape — escapeCelString percent-encodes everything outside the RFC-3986 path set, so
 * anything else means the generated JSON was edited.
 */
export function assertSafeCelScalar(value: string, field: string): void {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${field}: expected a string, got ${JSON.stringify(value)}.`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(
      `Unsafe ${field} ${JSON.stringify(value)}: must not contain control characters — it is ` +
        `interpolated into a single-quoted YAML scalar that a privileged \`gcloud … import\` ` +
        `consumes, where a raw newline injects sibling keys into the extension chain.`,
    );
  }
}

/**
 * The pathnames the platform reserves for its own probes. Kept in step with
 * pool-server/server.ts LIVENESS_PATH / READINESS_PATH and with the chart's probe +
 * HealthCheckPolicy paths (deployment.ts, service.ts).
 */
export const RESERVED_PROBE_PATHS = ["/healthz", "/readyz"] as const;

/**
 * Fail the build when the app owns a platform probe path. See the call site in adapter.ts for
 * why this is a build error rather than a runtime shadow.
 */
export function assertProbePathsUnowned(app: {
  pathnames: readonly string[];
  staticPathnames: readonly string[];
  publicPathnames: readonly string[];
  basePath?: string;
}): void {
  const basePath = app.basePath ?? "";
  const owned = new Map<string, string>();
  const record = (pathname: string, kind: string): void => {
    if (typeof pathname !== "string") return;
    // Probes are requested WITHOUT the basePath (the kubelet and the health check target the
    // pod directly), so compare both forms.
    const bare =
      basePath && pathname.startsWith(basePath) ? pathname.slice(basePath.length) : pathname;
    for (const candidate of new Set([pathname, bare || "/"])) {
      if (
        (RESERVED_PROBE_PATHS as readonly string[]).includes(candidate) &&
        !owned.has(candidate)
      ) {
        owned.set(candidate, kind);
      }
    }
  };
  for (const p of app.pathnames) record(p, "a route");
  for (const p of app.staticPathnames) record(p, "a static output");
  for (const p of app.publicPathnames) record(p, "a public/ file");
  if (owned.size === 0) return;
  const details = [...owned.entries()].map(([p, kind]) => `${p} (${kind})`).join(", ");
  throw new Error(
    `[adapter-k8s] The app owns a reserved platform probe path: ${details}. ` +
      `${RESERVED_PROBE_PATHS.join(" and ")} are answered by the pool server itself — the ` +
      `kubelet's liveness/readiness probes, the Gateway HealthCheckPolicy, and the blue/green ` +
      `cutover gate all read them as this pod's verdict. If the app answered them instead, a ` +
      `static 200 would promote a pod whose instrumentation failed, and an authenticated or ` +
      `failing route would keep a healthy pod unready so no deploy could ever cut over. ` +
      `Rename the route/file (e.g. /health, /api/ready).`,
  );
}

export function assertSafeYamlScalar(value: string, field: string): void {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${field}: expected a string, got ${JSON.stringify(value)}.`);
  }
  // eslint-disable-next-line no-control-regex
  if (/["\\\x00-\x1f\x7f]/.test(value)) {
    throw new Error(
      `Unsafe ${field} ${JSON.stringify(value)}: must not contain double quotes, ` +
        `backslashes, or control characters — it is interpolated into a double-quoted ` +
        `YAML scalar that a privileged \`gcloud … import\` consumes.`,
    );
  }
}

export function assertSafeBucketName(bucket: string): void {
  if (typeof bucket !== "string" || !BUCKET_RE.test(bucket)) {
    throw new Error(
      `Invalid bucket name ${JSON.stringify(bucket)}: must match ${BUCKET_RE} ` +
        `(lowercase letters, digits, ".", "_", "-" only, 3-63 chars).`,
    );
  }
}

export function assertSafeProjectId(projectId: string): void {
  if (typeof projectId !== "string" || !PROJECT_ID_RE.test(projectId)) {
    throw new Error(
      `Invalid projectId ${JSON.stringify(projectId)}: must be a valid GCP project id ` +
        `(${PROJECT_ID_RE}: 6-30 chars, starts with a letter, lowercase letters/digits/hyphens).`,
    );
  }
}

/** RFC-1035 resource id used by Compute global addresses and Service Extensions. */
export function assertSafeGcpResourceName(
  name: unknown,
  field = "GCP resource name",
): asserts name is string {
  if (typeof name !== "string" || !GCP_RESOURCE_NAME_RE.test(name)) {
    throw new Error(
      `Invalid ${field} ${JSON.stringify(name)}: expected 1-63 lowercase letters, digits, or ` +
        `hyphens, starting with a letter and ending with a letter or digit.`,
    );
  }
}

/** GKE cluster name: RFC-1035 label, max 40 chars. */
export function assertSafeGkeClusterName(
  name: unknown,
  field = "GKE cluster name",
): asserts name is string {
  if (typeof name !== "string" || !GKE_CLUSTER_NAME_RE.test(name)) {
    throw new Error(
      `Invalid ${field} ${JSON.stringify(name)}: expected 1-40 lowercase letters, digits, or ` +
        `hyphens, starting with a letter and ending with a letter or digit.`,
    );
  }
}

// Keep every previously valid default. The digest comes last so a short release
// named after the truncated prefix can never have the same "-cluster" name.
export function defaultGkeClusterName(releaseName: string): string {
  assertSafeReleaseName(releaseName);
  const name = `${releaseName}-cluster`;
  if (name.length <= 40) return name;
  const digest = createHash("sha256").update(releaseName).digest("hex").slice(0, 12);
  const suffix = `-cluster-${digest}`;
  return releaseName.slice(0, 40 - suffix.length).replace(/-+$/, "") + suffix;
}

/** OCI registry host (with optional :port), e.g. us-central1-docker.pkg.dev or localhost:5000. */
export function assertSafeRegistryHost(
  host: unknown,
  field = "registry host",
): asserts host is string {
  const match = typeof host === "string" && host.length <= 253 ? REGISTRY_HOST_RE.exec(host) : null;
  if (!match || !isValidOptionalPort(match[1])) {
    throw new Error(
      `Invalid ${field} ${JSON.stringify(host)}: expected a lowercase hostname with optional :port.`,
    );
  }
}

/** GCP VPC network short name ("default") or full resource path ("projects/<p>/global/networks/<n>"). */
export function assertSafeVpcNetwork(
  network: unknown,
  field = "VPC network",
): asserts network is string {
  if (
    typeof network !== "string" ||
    (!GCP_RESOURCE_NAME_RE.test(network) && !VPC_NETWORK_PATH_RE.test(network))
  ) {
    throw new Error(
      `Invalid ${field} ${JSON.stringify(network)}: expected a VPC network name or ` +
        `projects/<project>/global/networks/<name> path.`,
    );
  }
}

/** GCP custom IAM role id (3-64 alphanumeric, underscore, or dot characters). */
export function assertSafeCustomIamRoleId(
  roleId: unknown,
  field = "custom IAM role id",
): asserts roleId is string {
  if (typeof roleId !== "string" || !CUSTOM_IAM_ROLE_ID_RE.test(roleId)) {
    throw new Error(
      `Invalid ${field} ${JSON.stringify(roleId)}: expected 3-64 characters matching [A-Za-z0-9_.].`,
    );
  }
}

export function assertSafeRegion(region: string): void {
  if (typeof region !== "string" || !REGION_RE.test(region)) {
    throw new Error(
      `Invalid region ${JSON.stringify(region)}: must match ${REGION_RE} ` +
        `(lowercase letters, digits, and hyphens only, starting with a letter).`,
    );
  }
}

/**
 * Kubernetes Secret NAME charset — the API's DNS-1123 subdomain rule, including dots.
 * Used for the internal-dispatch secretKeyRef override (cluster-sourced) and for
 * `imagePullSecrets` names from `next.config` — both land in bare/quoted YAML scalars in
 * the rendered pod spec, so they are validated at the point of consumption (AGENTS.md).
 */
export function assertSafeSecretName(name: string): void {
  try {
    assertSafeKubernetesObjectName(name, "Secret name");
  } catch {
    throw new Error(
      `Invalid Secret name ${JSON.stringify(name)}: must be a DNS-1123 subdomain ` +
        `(lowercase alphanumerics, "-", and ".", with each label at most 63 characters). ` +
        `It is interpolated into the rendered pod spec as a YAML scalar.`,
    );
  }
}

/**
 * `imagePullSecrets` block for a pod spec, or "" when nothing is configured.
 *
 * BAKED, not values-driven — the same pattern as user env/envFrom (the other operator
 * config that lands in the pod spec): `imagePullSecrets` comes from committed
 * `adapter.config.mjs`, is knowable at render time (unlike image digests, which only
 * exist after `docker push`), and baking it adds no unescaped helm-values sink. It also
 * keeps the fully-literal direct render (retained builds) free of `{{ }}` actions.
 *
 * Names are QUOTED (N61: `on`, `no`, `123` are valid Secret names but unquoted YAML
 * booleans/ints, which the apiserver refuses to unmarshal into a string field) and
 * validated here, at the point of consumption (AGENTS.md), even though validateConfig
 * checks them upstream.
 *
 * `indent` is the pod-spec key indent (the `- name:` entries sit two spaces deeper).
 * The returned block ends with "\n" so callers splice it flush between spec lines.
 */
export function renderImagePullSecrets(
  pullSecrets: readonly string[] | undefined,
  indent: string,
): string {
  if (pullSecrets === undefined || pullSecrets.length === 0) return "";
  const entries = pullSecrets.map((name) => {
    assertSafeSecretName(name);
    return `${indent}  - name: "${name}"`;
  });
  return `${indent}imagePullSecrets:\n${entries.join("\n")}\n`;
}

// N60 (SECURITY). Kubernetes resource quantities from `next.config`
// (`pools.*.resources.*`, `routingService.resources.*`) reach the rendered pod spec
// through TWO sinks, and NEITHER escaped anything before this validator existed:
//   - values.yaml -> `{{ (index .Values.pools "<p>").resources… }}` (deployment.ts).
//     helm does no escaping, so a value containing `"` + newline breaks out of the
//     quoted scalar. VERIFIED by rendering: memoryLimit
//     `512Mi"\n      hostNetwork: true\n      shareProcessNamespace: true\n      _pad: "`
//     produced VALID YAML with `hostNetwork: true` on the POD — which defeats the
//     hardening block above it and, per N19 in network-policy.ts, voids BOTH
//     NetworkPolicy postures ("Neither GKE Dataplane V2 nor Calico enforce network
//     policies for Pods that use the spec.hostNetwork: true setting"), putting the pod on
//     the node network alongside the metadata server.
//   - routing-service-deployment.ts interpolates the quantity UNQUOTED (`cpu: ${cpuReq}`),
//     so it needs no quote-escaping at all: `250m\n              INJECTED: yes` injected a
//     sibling key on the first try.
// A deliberately narrow subset of the real quantity grammar (no exponent/`e` forms, no
// bare SI `k`/`M`): everything a pod spec needs, nothing that can carry a YAML breakout.
const QUANTITY_RE = /^[0-9]+(\.[0-9]+)?(m|[KMGTPE]i?)?$/;

export function assertSafeQuantity(value: string, field: string): void {
  if (typeof value !== "string" || !QUANTITY_RE.test(value)) {
    throw new Error(
      `Invalid Kubernetes quantity ${JSON.stringify(value)} for ${field}: must match ` +
        `${QUANTITY_RE} (e.g. "250m", "1", "1.5", "512Mi", "2Gi"). Resource quantities are ` +
        `interpolated into the rendered pod spec, so anything outside this charset is ` +
        `rejected rather than escaped.`,
    );
  }
}

// N85. `readinessProbe.httpGet.path: ${readinessPath}` (deployment.ts) is another BARE YAML
// scalar sink. Same posture as the quantities above — a narrow charset, rejected rather than
// escaped. Absolute path, no whitespace, no YAML
// metacharacters; query strings are allowed because the pool matches on the parsed pathname.
const PROBE_PATH_RE = /^\/[A-Za-z0-9._~\-/]*(\?[A-Za-z0-9._~\-/=&%]*)?$/;

export function assertSafeProbePath(value: string, field: string): void {
  if (typeof value !== "string" || value.length > 256 || !PROBE_PATH_RE.test(value)) {
    throw new Error(
      `Invalid probe path ${JSON.stringify(value)} for ${field}: must match ${PROBE_PATH_RE} ` +
        `(e.g. "/readyz"). The path is interpolated into the rendered pod spec as a bare YAML ` +
        `scalar, so anything outside this charset is rejected rather than escaped.`,
    );
  }
}

// N60. Scaling knobs are interpolated as BARE YAML scalars — `minReplicas: {{ … }}`
// (hpa.ts, via values.yaml) and `minReplicas: ${minReplicas}` (routing-service-hpa.ts) —
// so a string carrying a newline injects a sibling key into the HPA spec exactly like the
// quantity sink above. Require a real integer in a sane range at every consumption point.
function assertSafeInteger(value: number, field: string, min: number, max: number): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `Invalid ${field}: expected an integer between ${min} and ${max}, got ` +
        `${JSON.stringify(value)}. Scaling values are interpolated into the rendered ` +
        `HorizontalPodAutoscaler/Deployment spec as bare YAML scalars.`,
    );
  }
}

export function assertSafeReplicaCount(value: number, field: string): void {
  assertSafeInteger(value, field, 0, 5000);
}

export function assertSafeTargetCPU(value: number, field: string): void {
  // HPA `averageUtilization` is a percentage of the pod's REQUESTED cpu, not of one core, so
  // values above 100 are valid and common (a pool that requests 250m and is happy running at
  // 500m targets 200). Capping at 100 rejected working configurations at chart-generation
  // time. The bound that matters here is only "a positive integer that cannot break out of
  // the bare YAML scalar it is interpolated into"; 10000 is a sanity ceiling, not an API one.
  assertSafeInteger(value, field, 1, 10_000);
}

// N61. Pool names are operator-supplied (`next.config` `pools` keys) and land in K8s
// LABEL VALUES (`app.kubernetes.io/component`), label SELECTORS, and an HTTPRoute header
// match value. Two failures the old `/^[a-z0-9-]+$/` allowed:
//   - Every YAML 1.1 boolean word (`on`, `no`, `y`, `off`, `true`) and bare integers.
//     Unquoted, `component: on` renders a YAML BOOLEAN; `helm template` accepts it (exit
//     0) and the apiserver then rejects the chart — verified:
//     `error: unable to decode …: json: cannot unmarshal bool into Go struct field
//     ObjectMeta.metadata.labels of type string` (sigs.k8s.io/yaml -> go-yaml v2). The
//     templates now QUOTE every interpolated pool name, which is the real fix; this
//     charset is the second line of defence.
//   - A leading/trailing hyphen, which is an invalid label value and an invalid DNS-1123
//     name component (`-api` / `api-`).
const POOL_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

// The 63-char bound here is the DNS-1123 / label-value ceiling, NOT the name budget: the
// tighter 40-char cap (and the combined release+pool arithmetic) lives in validateConfig,
// whose error message spells out why. Keeping this one loose lets that message win.
export function assertSafePoolName(poolName: string): void {
  if (typeof poolName !== "string" || poolName.length > 63 || !POOL_NAME_RE.test(poolName)) {
    throw new Error(
      `Invalid pool name ${JSON.stringify(poolName)}: must match ${POOL_NAME_RE} (lowercase letters, ` +
        `digits and hyphens; must start and end with a letter or digit), max 63 chars.`,
    );
  }
}

/** Target component name emitted into pod env and bounded OTEL attributes. */
export function assertSafeTelemetryProviderName(providerName: string): void {
  if (
    typeof providerName !== "string" ||
    providerName.length > 63 ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(providerName)
  ) {
    throw new Error(
      `Invalid telemetry provider name ${JSON.stringify(providerName)}: expected a target ` +
        `component name (lowercase letters, digits and single hyphens, max 63 characters).`,
    );
  }
}

export function assertSafeNodeArchitecture(
  arch: unknown,
  field = "nodeArchitecture",
): asserts arch is "amd64" | "arm64" {
  if (arch !== "amd64" && arch !== "arm64") {
    throw new Error(`Invalid ${field} ${JSON.stringify(arch)}: expected "amd64" or "arm64".`);
  }
}

import type { EnvValue, EnvFromSource } from "../../types.js";

/**
 * POSIX-ish env var name grammar enforced at both config validation and template render time.
 * Deliberately excludes lowercase: a lowercase name is almost always a typo for an uppercase
 * built-in and could otherwise sneak past reserved-name checks or inject YAML.
 */
export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Single source of truth for adapter-owned container environment variables (pool + routing tier).
 * Shared by `validateConfig` and `renderUserEnvBlocks` so user config can never shadow a built-in
 * control such as `ROUTING_FAIL_OPEN` (fail-closed middleware), `BAKED_CONFIG_DIR` (S1 manifest
 * integrity), or `NEXT_BUILD_ID` (Valkey key namespace).
 *
 * `NEXT_DEPLOYMENT_ID` is NOT unconditionally reserved here because it is emitted only when
 * `next.config` sets `deploymentId`; `renderUserEnvBlocks` rejects it conditionally when present.
 */
export const RESERVED_ENV_NAMES = new Set([
  "ROUTING_DRAIN_DELAY_MS",
  "ROUTING_FAIL_OPEN",
  "ROUTING_TRANSPORT",
  "ROUTING_REQUEST_TIMEOUT_MS",
  "TLS_CERT_FILE",
  "TLS_KEY_FILE",
  "HEALTH_PORT",
  "NAMESPACE",
  "BAKED_CONFIG_DIR",
  "NODE_ENV",
  "NEXT_BUILD_ID",
  "POOL_NAME",
  "RELEASE_NAME",
  "ADAPTER_K8S_PROVIDER_NAME",
  "ADAPTER_K8S_LISTEN_HOST",
  "ADAPTER_K8S_MIDDLE_CACHE",
  "ADAPTER_K8S_RETENTION_FILE",
  "ADAPTER_K8S_INITIAL_BUILD_MISMATCH",
  "ADAPTER_K8S_EXTERNAL_REWRITE_ALLOW_LOOPBACK",
  "INTERNAL_HEADER_SECRET",
  "VALKEY_URL",
  "VALKEY_AUTH",
  "VALKEY_CA_CERT",
  "PORT",
  "CONFIG_DIR",
]);

/**
 * User-supplied runtime environment, rendered for a container spec whose fields sit at
 * 10-space indent (both the pool and routing-service Deployments). Every env var name is
 * validated at consumption against `ENV_NAME_RE` and `RESERVED_ENV_NAMES` (plus conditional
 * `NEXT_DEPLOYMENT_ID`) so neither direct template callers nor config files can inject YAML
 * or shadow adapter-owned built-ins (Kubernetes resolves duplicate `env:` entries last-wins).
 *
 * Every interpolated string is JSON.stringify'd (env values must be YAML strings; a bare
 * `1.20` or `yes` would parse as a float/bool and be rejected at apply time) and then
 * escapeHelmActions'd — chart templates are Go-template-evaluated before the YAML is parsed
 * (S5). Extracted from the pool Deployment when the routing tier needed the same blocks: a
 * NODE-runtime middleware reads process.env in the ROUTING container, and only pools
 * rendered user env (full run, middleware-general "allows to access env variables").
 */
// YAML 1.1 (used by sigs.k8s.io/yaml -> go-yaml v2 in Helm/apiserver) parses unquoted
// boolean/null words (`Y`, `N`, `ON`, `OFF`, `YES`, `NO`, `TRUE`, `FALSE`, `NULL`), bare
// exponent tokens (`E0`, `e1`), merge (`<<`), and leading-digit/sign/dot tokens (`010`,
// `1.20`, `.inf`) as non-strings, which the API server then rejects for string fields and
// map keys. Quote only ambiguous keys so ordinary names (`API_URL`, `routing-manifest.json`)
// stay unquoted and byte-identical.
const YAML_11_AMBIGUOUS_BARE_KEY_RE =
  /^(?:y|yes|n|no|true|false|on|off|null|<<|e[+-]?[0-9]+)$|^[0-9+.~-]/i;

export function formatYaml11Key(key: string): string {
  return YAML_11_AMBIGUOUS_BARE_KEY_RE.test(key) ? escapeHelmActions(JSON.stringify(key)) : key;
}

export function renderUserEnvBlocks(
  env: Record<string, EnvValue> | undefined,
  envFrom: EnvFromSource[] | undefined,
  options?: { hasDeploymentId?: boolean },
): { userEnv: string; userEnvFrom: string } {
  const yamlStr = (value: string): string => escapeHelmActions(JSON.stringify(value));
  const envEntries = Object.entries(env ?? {}).map(([name, value]) => {
    if (!ENV_NAME_RE.test(name)) {
      throw new Error(
        `Invalid environment variable name ${JSON.stringify(name)}: must match ${ENV_NAME_RE}.`,
      );
    }
    if (
      RESERVED_ENV_NAMES.has(name) ||
      (options?.hasDeploymentId && name === "NEXT_DEPLOYMENT_ID")
    ) {
      throw new Error(
        `Environment variable "${name}" is reserved by adapter-k8s and cannot be overridden in user env.`,
      );
    }
    const yamlName = formatYaml11Key(name);
    if (typeof value === "string") {
      return `            - name: ${yamlName}\n              value: ${yamlStr(value)}`;
    }
    const isSecret = "secret" in value;
    const refKind = isSecret ? "secretKeyRef" : "configMapKeyRef";
    const refName = isSecret ? value.secret : value.configMap;
    const optional = value.optional === true ? `\n                  optional: true` : "";
    return (
      `            - name: ${yamlName}\n` +
      `              valueFrom:\n` +
      `                ${refKind}:\n` +
      `                  name: ${yamlStr(refName)}\n` +
      `                  key: ${yamlStr(value.key)}${optional}`
    );
  });
  const userEnv = envEntries.length > 0 ? "\n" + envEntries.join("\n") : "";

  const envFromEntries = (envFrom ?? []).map((source) => {
    const isSecret = "secret" in source;
    const refKind = isSecret ? "secretRef" : "configMapRef";
    const refName = isSecret ? source.secret : source.configMap;
    const prefix = source.prefix ? `\n              prefix: ${yamlStr(source.prefix)}` : "";
    const optional = source.optional === true ? `\n                optional: true` : "";
    return (
      `            - ${refKind}:\n` +
      `                name: ${yamlStr(refName)}${optional}${prefix}`
    );
  });
  const userEnvFrom =
    envFromEntries.length > 0 ? `\n          envFrom:\n${envFromEntries.join("\n")}` : "";

  return { userEnv, userEnvFrom };
}

const GCP_SA_ID_MIN_LEN = 6;
const GCP_SA_ID_MAX_LEN = 30;
const GCP_CERT_RESOURCE_MAX_LEN = 63;

/**
 * Derive a GCP service account ID (`<id>@<project>.iam.gserviceaccount.com`) that fits GCP's
 * 6..30 char limit (`^[a-z]([-a-z0-9]{4,28}[a-z0-9])$`). Preserves `${releaseName}-${suffix}`
 * verbatim whenever it fits, and adds an 8-char SHA-256 discriminator when truncating (or
 * padding a 1-2 char release name) so long releases stay valid and consistent across `init`,
 * Workload Identity KSA annotations, and `destroy`.
 */
export function gcpServiceAccountId(releaseName: string, suffix: "deploy" | "cli"): string {
  assertSafeReleaseName(releaseName);
  const candidate = `${releaseName}-${suffix}`;
  if (candidate.length >= GCP_SA_ID_MIN_LEN && candidate.length <= GCP_SA_ID_MAX_LEN) {
    return candidate;
  }
  const hash = createHash("sha256").update(candidate).digest("hex").slice(0, 8);
  if (candidate.length < GCP_SA_ID_MIN_LEN) {
    return `${releaseName}-${hash}-${suffix}`;
  }
  const maxPrefix = GCP_SA_ID_MAX_LEN - 1 - hash.length - 1 - suffix.length;
  const prefix = releaseName.slice(0, maxPrefix).replace(/-+$/, "");
  return `${prefix}-${hash}-${suffix}`;
}

// Flattening dots loses the distinction between a.b.org and a-b.org. Hash the original
// identity for every name, including short names, so wildcard and literal host spellings
// cannot claim one another's generated resource name.
function certificateResourceName(raw: string, identity: string): string {
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 12);
  return `${raw.slice(0, GCP_CERT_RESOURCE_MAX_LEN - hash.length - 1).replace(/-+$/, "")}-${hash}`;
}

/**
 * Derive a Certificate Manager DNS authorization name (max 63 chars, RFC-1035 label) keyed on
 * the host's base domain (`example.com` and `*.example.com` share one DNS authorization).
 */
export function gcpDnsAuthorizationName(releaseName: string, host: string): string {
  assertSafeReleaseName(releaseName);
  assertSafeHostname(host);
  const baseDomain = host.replace(/^\*\./, "");
  const raw = `${releaseName}-dns-auth-${baseDomain.replaceAll(".", "-")}`;
  return certificateResourceName(raw, baseDomain);
}

/**
 * Derive a Certificate Manager map entry name (max 63 chars, RFC-1035 label). Wildcard hosts
 * (`*.example.com`) carry an explicit discriminator + host hash so they never collide with the
 * apex (`example.com`) or a literal `wildcard.example.com` entry.
 */
export function gcpCertMapEntryName(releaseName: string, host: string): string {
  assertSafeReleaseName(releaseName);
  assertSafeHostname(host);
  const safeDomain = host.replace(/^\*\./, "wildcard.").replaceAll(".", "-");
  return certificateResourceName(`${releaseName}-certmap-entry-${safeDomain}`, host);
}
