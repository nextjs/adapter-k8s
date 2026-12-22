// src/cutover/traffic.ts
// GitOps PR2: Phase E1 — the selector cutover, moved verbatim from src/cli/deploy.ts step 7c
// and src/cli/rollback.ts step 4 (snapshot-first, full-`/spec/selector` replace where a
// snapshot exists, by-NAME addressing because Helm rewrites the `managed-by` label).
import { randomUUID } from "node:crypto";
import {
  replaceServiceSelector,
  unfinishedWarmup,
  verifyWarmup,
  type WarmupResume,
} from "./service-selector.js";
import { execCapture, EXEC_TIMEOUTS } from "../cli/exec.js";
import { sanitizeForTerminal } from "../cli/terminal.js";
import { sanitizeK8sName } from "../emit/templates/utils.js";
import { revertRoutingServiceToBuild } from "./edge.js";
import { assertSafeBuildId } from "../emit/templates/utils.js";
import type { AdapterState } from "../cli/state.js";
import { CutoverExitError, type CutoverDeps } from "./inputs.js";

// 7c (E1). Cut traffic over: patch each active Service selector to the new build.
// MUST use the exact same sanitizer that stamped the pod labels (sanitizeK8sName,
// which prepends `b-` when the build id starts with a non-letter). An inline
// transform that omits the `b-` prefix writes a selector that matches no pods:
// the Service drains to zero endpoints, its standalone NEG empties, and the LB
// returns 503 `failed_to_connect_to_backend` for every origin request (only CDN
// cache hits survive). This bit us on build ids beginning with a digit.
// (safeBuildId is computed once in step 7 above and reused here.)
export async function switchTrafficToNewBuild(opts: {
  confirmRouting?: (() => Promise<void>) | undefined;
  releaseName: string;
  namespace: string;
  safeBuildId: string;
  projectId?: string | undefined;
  expectedCurrentBuildId: string | null;
  pools: string[];
  hasPortableOrigin: boolean;
  defaultPool: string;
  deps: CutoverDeps;
  restoreWarmedHpas: () => Promise<void>;
}): Promise<void> {
  const {
    releaseName,
    namespace,
    safeBuildId,
    expectedCurrentBuildId,
    pools,
    hasPortableOrigin,
    defaultPool,
    deps,
  } = opts;
  console.log(`  → Switching traffic to new build...`);
  const writer = randomUUID();
  const patchFailures: { pool: string; service: string; stderr: string }[] = [];
  const patchedServices: string[] = [];
  const originalServiceSelectors = new Map<string, Record<string, string>>();
  const serviceAnnotations = new Map<string, Record<string, string>>();
  const patchedServiceSelectors = new Map<string, Record<string, string>>();

  // A topology-changing rollback may have redirected a stable Service to a fallback pool.
  // Read every selector before changing any of them so cutover restores both component and
  // version, and a partial failure can put the exact live selectors back.
  // Order pools canonically (defaultPool first so the primary pool acts as the shared CAS
  // lock, remaining pools sorted by active Service name, and portable origin last so it is
  // never switched if a pool fails). Without canonical ordering, competing deploys whose
  // `pools` arrays are permuted can patch disjoint Services first and split traffic.
  const orderedPools = [...pools].sort((a, b) => {
    if (a === defaultPool && b !== defaultPool) return -1;
    if (b === defaultPool && a !== defaultPool) return 1;
    return sanitizeK8sName(`${releaseName}-${a}`).localeCompare(
      sanitizeK8sName(`${releaseName}-${b}`),
    );
  });
  const serviceDestinations = [
    ...orderedPools.map((pool) => ({ servicePool: pool, targetPool: pool })),
    ...(hasPortableOrigin ? [{ servicePool: "origin", targetPool: defaultPool }] : []),
  ];
  for (const { servicePool } of serviceDestinations) {
    const activeServiceName = sanitizeK8sName(`${releaseName}-${servicePool}`);
    const read = await execCapture(
      "kubectl",
      ["get", "service", activeServiceName, "-n", namespace, "-o", "json"],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    let selector: unknown;
    if (read.exitCode === 0) {
      try {
        const object = JSON.parse(read.stdout);
        selector = object?.spec?.selector;
        serviceAnnotations.set(activeServiceName, object?.metadata?.annotations ?? {});
      } catch {
        selector = undefined;
      }
    }
    if (
      !selector ||
      typeof selector !== "object" ||
      Array.isArray(selector) ||
      Object.values(selector).some((value) => typeof value !== "string")
    ) {
      patchFailures.push({
        pool: servicePool,
        service: activeServiceName,
        stderr:
          sanitizeForTerminal(read.stderr.trim()) ||
          `could not read an exact Service selector (kubectl exited ${read.exitCode})`,
      });
      continue;
    }
    const blocked = unfinishedWarmup(
      activeServiceName,
      selector as Record<string, string>,
      serviceAnnotations.get(activeServiceName),
    );
    if (blocked) {
      patchFailures.push({ pool: servicePool, service: activeServiceName, stderr: blocked });
      continue;
    }
    originalServiceSelectors.set(activeServiceName, selector as Record<string, string>);
    if (
      expectedCurrentBuildId &&
      (selector as Record<string, string>)["app.kubernetes.io/version"] !==
        sanitizeK8sName(expectedCurrentBuildId)
    ) {
      patchFailures.push({
        pool: servicePool,
        service: activeServiceName,
        stderr:
          `selector changed concurrently: expected version ` +
          `${sanitizeK8sName(expectedCurrentBuildId)}, found ` +
          `${JSON.stringify((selector as Record<string, string>)["app.kubernetes.io/version"])}`,
      });
    }
  }

  if (patchFailures.length === 0) {
    for (const { servicePool, targetPool } of serviceDestinations) {
      const activeServiceName = sanitizeK8sName(`${releaseName}-${servicePool}`);
      const originalSelector = originalServiceSelectors.get(activeServiceName)!;
      const nextSelector = {
        ...originalSelector,
        "app.kubernetes.io/component": targetPool,
        "app.kubernetes.io/version": safeBuildId,
      };
      const patchResult = await replaceServiceSelector({
        writer,
        namespace,
        service: activeServiceName,
        confirmRouting: opts.confirmRouting,
        original: originalSelector,
        next: nextSelector,
        annotations: serviceAnnotations.get(activeServiceName),
        projectId: opts.projectId,
      });
      if (patchResult.uncertain) {
        // N67: restore temporary warm-up HPA bounds on this abort path too — leaving a
        // raised replica floor and warm-floor marker on an abandoned build violates N67.
        await opts.restoreWarmedHpas();
        deps.onTrafficSwitched?.();
        throw new Error(
          `Cannot determine the active selector for ${activeServiceName}. Both builds remain running. Inspect traffic before retrying.`,
        );
      }
      if (patchResult.exitCode !== 0) {
        patchFailures.push({
          pool: servicePool,
          service: activeServiceName,
          stderr: sanitizeForTerminal(patchResult.stderr.trim()),
        });
        // No further pool should be promoted once recovery is inevitable.
        break;
      } else {
        patchedServices.push(activeServiceName);
        patchedServiceSelectors.set(activeServiceName, nextSelector);
      }
    }
  }

  // If ANY pool's selector patch failed, some/all Services still point at the old
  // build. Deleting old deployments now would strand those Services with zero healthy
  // endpoints. Abort the cutover, leave the previous build in place, and fail loudly
  // rather than proceeding to the cleanup below and printing "Deploy complete".
  if (patchFailures.length > 0) {
    const revertFailures: string[] = [];
    for (const serviceName of patchedServices) {
      const originalSelector = originalServiceSelectors.get(serviceName)!;
      const patchedSelector = patchedServiceSelectors.get(serviceName)!;
      const revertResult = await replaceServiceSelector({
        writer,
        undo: true,
        namespace,
        service: serviceName,
        original: patchedSelector,
        next: originalSelector,
        annotations: serviceAnnotations.get(serviceName),
        projectId: opts.projectId,
      });
      if (revertResult.exitCode !== 0) revertFailures.push(serviceName);
    }
    // N25: the pools stay on the previous build, so the edge must too.
    const edge = await deps.restoreEdgeToPreviousBuild();
    // N67: restore the chart's autoscaling bounds on the build we are abandoning.
    await opts.restoreWarmedHpas();
    console.error(`\n  DEPLOY FAILED: traffic was NOT switched to the new build.`);
    console.error(
      `  ${patchFailures.length} of ${serviceDestinations.length} Service selector patch(es) failed:`,
    );
    for (const f of patchFailures) {
      console.error(
        // L14: the patch stderr is apiserver-sourced.
        `    - pool "${f.pool}" (service ${f.service}): ` +
          `${sanitizeForTerminal(f.stderr) || "unknown error"}`,
      );
    }
    if (revertFailures.length > 0) {
      // At least one active Service selector still points at the new build (split traffic).
      // Signal the caller so this live serving build is never recorded as a failed promotion.
      deps.onTrafficSwitched?.();
      console.error(`  WARNING: failed to restore selector(s) for: ${revertFailures.join(", ")}.`);
      console.error(`  Traffic may be split across builds; repair those Services manually.`);
    } else if (patchedServices.length > 0) {
      console.error(`  Any successful selector patches were restored to their prior values.`);
    }
    console.error(`  Old deployments were left in place.`);
    for (const line of deps.edgeStatusLines(edge)) console.error(line);
    console.error(`  No cleanup was performed. Investigate and re-run the deploy.\n`);
    console.error(`  Diagnose:  npx adapter-k8s doctor`);
    // Do NOT write committed state here: traffic did not switch, so the previously-serving
    // build is still current. Recording the new build as current would strand the real
    // rollback target on the next deploy/rollback.
    throw new CutoverExitError(1);
  }
}

/** The service→pool routing plan a revert flips, plus the exact selectors to restore. */
export interface RevertSelectorPlan {
  resume?: WarmupResume;
  serviceDestinations: { servicePool: string; targetPool: string }[];
  originalSelectors: Map<string, Record<string, string>>;
  annotations?: Map<string, Record<string, string>>;
}

// N70 (rollback step 3.5): Helm is not rolled back, so HTTPRoute still carries the
// former-current topology. Every Service selector that will be changed must be captured
// before the edge is reverted. This is required even when pool topology is unchanged: the
// portable origin's component is the build's default pool, not the Service suffix "origin",
// so a guessed partial-failure restore would drain it to zero endpoints.
export async function snapshotRevertSelectors(opts: {
  resumeLabel?: string | undefined;
  expectedUid?: string | undefined;
  releaseName: string;
  namespace: string;
  poolNames: string[];
  currentPoolNames: string[];
  previousBuildId: string;
  state: AdapterState;
}): Promise<RevertSelectorPlan> {
  const { releaseName, namespace, poolNames, currentPoolNames, previousBuildId, state } = opts;
  const targetPoolSet = new Set(poolNames);
  const currentOnlyPools = currentPoolNames.filter((pool) => !targetPoolSet.has(pool));
  const fallbackTargetPool = poolNames[0]!;
  let hasPortableOrigin = Boolean(state.defaultPools);
  const originLookup = await execCapture(
    "kubectl",
    [
      "get",
      "service",
      sanitizeK8sName(`${releaseName}-origin`),
      "-n",
      namespace,
      "--ignore-not-found",
      "-o",
      "name",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (originLookup.exitCode !== 0) {
    throw new Error(
      `Could not determine whether the portable origin Service exists: ` +
        `${sanitizeForTerminal(originLookup.stderr.trim()) || `kubectl exited ${originLookup.exitCode}`}`,
    );
  }
  hasPortableOrigin =
    originLookup.stdout.trim() === `service/${sanitizeK8sName(`${releaseName}-origin`)}`;
  const targetDefaultPool = state.defaultPools?.[previousBuildId] ?? fallbackTargetPool;
  const orderedPoolNames = [...poolNames].sort((a, b) => {
    if (a === targetDefaultPool && b !== targetDefaultPool) return -1;
    if (b === targetDefaultPool && a !== targetDefaultPool) return 1;
    return sanitizeK8sName(`${releaseName}-${a}`).localeCompare(
      sanitizeK8sName(`${releaseName}-${b}`),
    );
  });
  const orderedCurrentOnlyPools = [...currentOnlyPools].sort((a, b) =>
    sanitizeK8sName(`${releaseName}-${a}`).localeCompare(sanitizeK8sName(`${releaseName}-${b}`)),
  );
  const serviceDestinations = [
    ...orderedPoolNames.map((pool) => ({ servicePool: pool, targetPool: pool })),
    ...orderedCurrentOnlyPools.map((pool) => ({
      servicePool: pool,
      targetPool: fallbackTargetPool,
    })),
    ...(hasPortableOrigin
      ? [
          {
            servicePool: "origin",
            targetPool: targetDefaultPool,
          },
        ]
      : []),
  ];
  if (
    opts.resumeLabel !== undefined &&
    (serviceDestinations.length !== 1 ||
      currentPoolNames.length !== 1 ||
      poolNames.length !== 1 ||
      currentPoolNames[0] !== poolNames[0] ||
      state.previousBuildId !== previousBuildId ||
      sanitizeK8sName(state.buildId) === sanitizeK8sName(previousBuildId))
  ) {
    throw new Error("Cannot resume warm-up: requires one unchanged pool and one Service");
  }
  const originalSelectors = new Map<string, Record<string, string>>();
  const annotations = new Map<string, Record<string, string>>();
  const expectedCurrentVersion = sanitizeK8sName(state.buildId);
  const expectedPreviousVersion = sanitizeK8sName(previousBuildId);
  for (const { servicePool } of serviceDestinations) {
    const serviceName = sanitizeK8sName(`${releaseName}-${servicePool}`);
    if (originalSelectors.has(serviceName)) continue;
    const read = await execCapture(
      "kubectl",
      ["get", "service", serviceName, "-n", namespace, "-o", "json"],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    let selector: unknown;
    let uid: unknown;
    if (read.exitCode === 0) {
      try {
        const object = JSON.parse(read.stdout);
        selector = object?.spec?.selector;
        uid = object?.metadata?.uid;
        annotations.set(serviceName, object?.metadata?.annotations ?? {});
      } catch {
        selector = undefined;
      }
    }
    if (
      !selector ||
      typeof selector !== "object" ||
      Array.isArray(selector) ||
      Object.values(selector).some((value) => typeof value !== "string")
    ) {
      throw new Error(
        `Could not read the exact selector for rollback Service ` +
          `${serviceName} (kubectl exited ${read.exitCode}${read.stderr.trim() ? `: ${sanitizeForTerminal(read.stderr.trim())}` : ""}). ` +
          `Traffic was NOT switched; refusing to patch selectors without a reversible snapshot.`,
      );
    }
    if (opts.resumeLabel !== undefined) {
      if (
        typeof uid !== "string" ||
        !uid ||
        (opts.expectedUid !== undefined && opts.expectedUid !== uid)
      )
        throw new Error("Cannot resume warm-up: Service identity changed or missing");
      const resume = { label: opts.resumeLabel, uid };
      const constraints = { ...(selector as Record<string, string>) };
      delete constraints[resume.label];
      const original = {
        ...constraints,
        "app.kubernetes.io/name": releaseName,
        "app.kubernetes.io/component": servicePool,
        "app.kubernetes.io/version": sanitizeK8sName(state.buildId),
      };
      const next = { ...original, "app.kubernetes.io/version": sanitizeK8sName(previousBuildId) };
      verifyWarmup(
        resume,
        original,
        next,
        annotations.get(serviceName),
        selector as Record<string, string>,
      );
      originalSelectors.set(serviceName, original);
      return { serviceDestinations, originalSelectors, annotations, resume };
    }
    const blocked = unfinishedWarmup(
      serviceName,
      selector as Record<string, string>,
      annotations.get(serviceName),
    );
    if (blocked) throw new Error(blocked);
    // Guard against a concurrent deploy that already switched selectors to a third build
    // before committing state: without this check, snapshotRevertSelectors would capture
    // the competitor's version as `original` and flipSelectorsToPreviousBuild's JSON-Patch
    // CAS would overwrite that competitor's live traffic. Accept `expectedPreviousVersion`
    // as well so retries after an interrupted rollback commit (and retained Services for
    // pools removed in `state.buildId`) still succeed cleanly.
    const liveVersion = (selector as Record<string, string>)["app.kubernetes.io/version"];
    if (liveVersion !== expectedCurrentVersion && liveVersion !== expectedPreviousVersion) {
      throw new Error(
        `Rollback Service ${serviceName} selector changed concurrently: expected version ` +
          `${expectedCurrentVersion} (or ${expectedPreviousVersion} on retry), ` +
          `found ${JSON.stringify(liveVersion)}. Traffic was NOT switched; refusing to overwrite ` +
          `a selector that no longer matches the committed build pair.`,
      );
    }
    originalSelectors.set(serviceName, selector as Record<string, string>);
  }
  return { serviceDestinations, originalSelectors, annotations };
}

// Rollback step 4 (E1's mirror). Switch traffic: patch active Service selectors to the
// previous build.
// The selector value MUST use the same sanitizer that stamped the pod label
// (sanitizeK8sName prepends `b-` when the build id starts with a non-letter). A
// divergent value (the old inline sanitizer omitted the `b-` prefix) matches no pods,
// draining the active Service to zero endpoints and 503'ing the site on rollback.
//
// Switch each target Service (`<release>-<pool>`) by NAME, then redirect Services that only
// exist in the still-installed HTTPRoute topology to a real target pool. (The template's
// `managed-by: adapter-k8s-active` label is overwritten by Helm to `managed-by: Helm`,
// so a label selector would match nothing, patch ZERO Services, skip the failure guard,
// and strand the site when the current build is scaled down.)
export async function flipSelectorsToPreviousBuild(opts: {
  confirmRouting?: (() => Promise<void>) | undefined;
  confirmState?: (() => Promise<void>) | undefined;
  releaseName: string;
  namespace: string;
  currentBuildId: string;
  previousBuildId: string;
  safePreviousBuild: string;
  projectId?: string | undefined;
  plan: RevertSelectorPlan;
  state: AdapterState;
  registry: string | undefined;
}): Promise<void> {
  const { releaseName, namespace, currentBuildId, previousBuildId, safePreviousBuild, state } =
    opts;
  const { serviceDestinations, originalSelectors } = opts.plan;
  const writer = randomUUID();
  const patchFailures: { service: string; stderr: string }[] = [];
  const patchedServices: { service: string; selector: Record<string, string> }[] = [];
  console.log(`  → Switching traffic to previous build...`);
  for (const { servicePool, targetPool } of serviceDestinations) {
    const svcName = sanitizeK8sName(`${releaseName}-${servicePool}`);
    const originalSelector = originalSelectors.get(svcName)!;
    const nextSelector = {
      ...originalSelector,
      "app.kubernetes.io/component": targetPool,
      "app.kubernetes.io/version": safePreviousBuild,
    };
    const patchResult = await replaceServiceSelector({
      writer,
      namespace,
      service: svcName,
      original: originalSelector,
      next: nextSelector,
      annotations: opts.plan.annotations?.get(svcName),
      resume: opts.plan.resume,
      confirmRouting: opts.confirmRouting,
      confirmState: opts.confirmState,
      projectId: opts.projectId,
    });
    if (patchResult.exitCode !== 0) {
      if (opts.plan.resume || patchResult.uncertain)
        throw new Error(
          `Cannot confirm ${opts.plan.resume ? "resumed " : ""}cutover of ${svcName}: ${sanitizeForTerminal(patchResult.stderr.trim())}. Inspect live traffic and the recovery marker before retrying. Both builds were kept running.`,
        );
      patchFailures.push({
        service: svcName,
        stderr: sanitizeForTerminal(patchResult.stderr.trim()),
      });
      break;
    } else {
      patchedServices.push({ service: svcName, selector: nextSelector });
    }
  }

  // If any selector patch failed, traffic did not switch to the previous build.
  // Scaling the current deployment to 0 now would strand the still-current Services
  // with zero endpoints. Abort before scale-down, leaving the current build serving.
  if (patchFailures.length > 0) {
    const revertFailures: string[] = [];
    for (const { service: serviceName, selector: patchedSelector } of patchedServices) {
      const original = originalSelectors.get(serviceName)!;
      const revertResult = await replaceServiceSelector({
        writer,
        undo: true,
        namespace,
        service: serviceName,
        original: patchedSelector,
        next: original,
        annotations: opts.plan.annotations?.get(serviceName),
        projectId: opts.projectId,
      });
      if (revertResult.exitCode !== 0) revertFailures.push(serviceName);
    }

    // The routing tier (image + manifest) was already reverted to the PREVIOUS build in
    // step 3b, but the pools are staying on the CURRENT one — roll the edge FORWARD
    // again so the abort leaves edge and pools consistent (the current build's manifest
    // snapshot was retained at the start of 3b, so image AND manifest are restorable).
    // Without this, the abort message would claim everything is still on the current
    // build while the edge kept serving the previous build's middleware/manifest.
    let edgeRestored = false;
    let edgeError = "";
    try {
      // A rejected undo can mean a retry already owns traffic and committed.
      // Restoring B's edge here would overwrite that retry's routing config.
      if (revertFailures.length > 0)
        throw new Error(
          "Selector recovery could not confirm ownership. Keep the routing tier unchanged and inspect live traffic.",
        );
      assertSafeBuildId(currentBuildId);
      await revertRoutingServiceToBuild({
        releaseName,
        namespace,
        targetBuildId: currentBuildId,
        registry: opts.registry,
        targetImageDigest: state.routingImageDigests?.[currentBuildId],
        targetPlatform: state.targetPlatforms?.[currentBuildId],
      });
      edgeRestored = true;
    } catch (err) {
      edgeError = err instanceof Error ? err.message : String(err);
    }

    console.error(`\n  ROLLBACK FAILED: traffic was NOT switched to the previous build.`);
    console.error(`  ${patchFailures.length} Service selector patch(es) failed:`);
    for (const f of patchFailures) {
      console.error(`    - service ${f.service}: ${f.stderr || "unknown error"}`);
    }
    if (revertFailures.length > 0) {
      console.error(`  WARNING: failed to restore selector(s): ${revertFailures.join(", ")}.`);
      console.error(`  Traffic may be split across builds; repair those Services manually.`);
    } else {
      console.error(`  Successful selector patches were restored to the current build.`);
    }
    if (edgeRestored) {
      console.error(`  The routing edge (image + manifest) was restored to the current build.`);
    } else {
      console.error(
        `  WARNING: could not roll the routing edge forward to the current build ` +
          `(${currentBuildId}): ${edgeError || "unknown error"}`,
      );
      console.error(
        `  The edge (ext_proc) is still serving build ${previousBuildId}'s middleware and ` +
          `routing manifest AGAINST pools serving ${currentBuildId}. Mismatched routes fall ` +
          `back to pool-local re-resolution (invariant 1), but edge middleware is the ` +
          `PREVIOUS build's until repaired.`,
      );
      console.error(
        `  Recover by re-running the rollback after restoring trusted workload history.`,
      );
      console.error(
        `  Restore a verified chart or workload revision, including its image, dispatch Secret, ` +
          `architecture, and routing manifest. Do not reconstruct an image from deploy state.`,
      );
    }
    console.error(`  Both builds were left scaled up.`);
    console.error(`  State was not changed. Investigate and re-run the rollback.\n`);
    throw new CutoverExitError(1);
  }
}
