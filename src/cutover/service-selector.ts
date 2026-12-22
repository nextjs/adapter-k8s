import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isIP } from "node:net";
import { execCapture, EXEC_TIMEOUTS, type ExecCaptureResult } from "../cli/exec.js";
import {
  assertSafeAnnotationName,
  assertSafeGcpResourceName,
  assertSafeKubernetesObjectName,
  assertSafeNamespace,
  assertSafeServiceName,
} from "../emit/templates/utils.js";
import { GkeBackends } from "./gke-backends.js";

type Selector = Record<string, string>;
interface Pod {
  metadata: { name: string; uid: string; labels?: Selector; deletionTimestamp?: string };
  status: { podIP: string; conditions?: { type: string; status: string }[] };
}
const VERSION = "app.kubernetes.io/version";
const COMPONENT = "app.kubernetes.io/component";
const WARMUP_MS = 300_000;
const STABLE_MS = 30_000;
const RECOVERY_PATH = "/metadata/annotations/adapter-k8s.io~1backend-warmup";
const WRITER = "adapter-k8s.io/selector-writer";
const WRITER_PATH = "/metadata/annotations/adapter-k8s.io~1selector-writer";
const FENCE_PATH = "/metadata/annotations/adapter-k8s.io~1backend-warmup-fence";

export interface WarmupResume {
  label: string;
  uid: string;
}
export const warmupLabelPattern = /^adapter-k8s\.io\/warm-[0-9a-f]{32}$/;
const MARKER = "adapter-k8s.io/backend-warmup";

function overlapSelector(original: Selector, key: string) {
  const overlap = { ...original, [key]: "1" };
  delete overlap[VERSION];
  delete overlap[COMPONENT];
  return overlap;
}

// The caller derives both selectors independently from committed state. Never use
// the annotation as a source of labels, commands or destinations.
export function verifyWarmup(
  resume: WarmupResume,
  original: Selector,
  next: Selector,
  annotations: Selector | undefined,
  live: Selector,
) {
  const raw = annotations?.[MARKER];
  let recorded: unknown;
  try {
    recorded = JSON.parse(raw ?? "null");
  } catch {
    /* Treat malformed recovery data as a mismatch. */
  }
  labelSelector(original);
  labelSelector(next);
  if (
    !resume.uid ||
    unfinishedWarmup("rollback", original) ||
    unfinishedWarmup("rollback", next) ||
    !warmupLabelPattern.test(resume.label) ||
    !annotations?.["cloud.google.com/neg-status"] ||
    !raw ||
    !isDeepStrictEqual(live, overlapSelector(original, resume.label)) ||
    !isDeepStrictEqual(recorded, { original, next, label: resume.label })
  ) {
    throw new Error(
      "Cannot resume warm-up: expected the exact interrupted GKE rollback selector, label and build pair",
    );
  }
  return raw;
}

// An interrupted overlap selects a fixed set of pods. Carrying that label into a
// permanent selector would silently lose endpoints as those pods are replaced.
export function unfinishedWarmup(
  service: string,
  selector: Selector,
  annotations?: Selector,
): string | undefined {
  if (
    Object.hasOwn(annotations ?? {}, MARKER) ||
    Object.keys(selector).some((key) => key.startsWith("adapter-k8s.io/warm-"))
  ) {
    return `Service ${service} has an unfinished backend warm-up. Check for an active cutover. If interrupted, see docs/lifecycle.md for rollback --resume-warmup or manual recovery.`;
  }
  return undefined;
}

function labelSelector(selector: Selector): string {
  if (!Object.keys(selector).length) throw new Error("Refusing an empty pod selector");
  return Object.entries(selector)
    .map(([key, value]) => {
      assertSafeAnnotationName(key);
      if (!/^(?:[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?)?$/.test(value))
        throw new Error("Invalid pod selector value");
      return `${key}=${value}`;
    })
    .join(",");
}

/** A CAS on the complete selector also protects against simultaneous deploy/rollback commands. */
async function replace(
  namespace: string,
  service: string,
  from: Selector,
  to: Selector,
  extra: { op: string; path: string; value?: string }[] = [],
): Promise<ExecCaptureResult> {
  return execCapture(
    "kubectl",
    [
      "patch",
      "service",
      service,
      "-n",
      namespace,
      "--type=json",
      "--field-manager=helm",
      "-p",
      JSON.stringify([
        { op: "test", path: "/spec/selector", value: from },
        { op: "replace", path: "/spec/selector", value: to },
        ...extra,
      ]),
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
}

/**
 * GKE updates its NEG asynchronously after a selector change. Admit a bounded set of
 * verified incoming pods while retaining outgoing endpoints, then require Compute health
 * before removing the old version. The temporary label selects only these exact pods,
 * including when a topology-changing rollback changes the destination component.
 * Generic Services retain the single CAS operation.
 */
export async function replaceServiceSelector(opts: {
  namespace: string;
  service: string;
  original: Selector;
  next: Selector;
  annotations?: Record<string, string> | undefined;
  projectId?: string | undefined;
  resume?: WarmupResume | undefined;
  writer: string;
  undo?: boolean;
  confirmRouting?: (() => Promise<void>) | undefined;
  confirmState?: (() => Promise<void>) | undefined;
}): Promise<ExecCaptureResult & { uncertain?: boolean }> {
  const { namespace, service, original, next, annotations, projectId } = opts;
  assertSafeNamespace(namespace);
  assertSafeServiceName(service);
  const { resume } = opts;
  const blocked =
    unfinishedWarmup(service, original, resume ? undefined : annotations) ??
    unfinishedWarmup(service, next);
  if (blocked) return { exitCode: 1, stdout: "", stderr: blocked };
  labelSelector(original);
  labelSelector(next);
  // Helm annotates the active Services. Stamp even an A → A retry so a
  // delayed undo from the previous attempt cannot route to a scaled-down B.
  const ownership = { op: opts.undo ? "test" : "add", path: WRITER_PATH, value: opts.writer };
  const switchDirectly = async () => {
    try {
      await opts.confirmRouting?.();
    } catch (error) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : "Routing readiness check failed",
      };
    }
    const result = await replace(namespace, service, original, next, [ownership]);
    if (result.exitCode === 0) return result;
    // The API server may have committed a PATCH before kubectl lost the reply.
    // Compare the complete selector, including any topology changes, before undoing peers.
    const read = await execCapture(
      "kubectl",
      ["get", "service", service, "-n", namespace, "-o", "json"],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (read.exitCode === 0) {
      try {
        const live = JSON.parse(read.stdout);
        const current = live.spec.selector;
        if (!unfinishedWarmup(service, current, live.metadata?.annotations)) {
          // A retry can adopt a selector that's already at its destination.
          // Only the writer annotation distinguishes success from a rejected PATCH.
          if (
            isDeepStrictEqual(current, next) &&
            live.metadata?.annotations?.[WRITER] === opts.writer
          )
            return { exitCode: 0, stdout: "", stderr: "" };
          if (isDeepStrictEqual(current, original)) return result;
        }
      } catch {
        /* Preserve capacity when readback is inconclusive. */
      }
    }
    return { ...result, uncertain: true };
  };
  if (resume && !annotations?.["cloud.google.com/neg-status"])
    throw new Error("Cannot resume warm-up without a GKE NEG");
  if (!annotations?.["cloud.google.com/neg"] && !annotations?.["cloud.google.com/neg-status"])
    return switchDirectly();

  // GKE's admission webhook adds {ingress:true} to internal ClusterIP Services
  // too. That marker alone creates no NEG. Standalone exposed ports or an
  // observed NEG still require backend health and fail closed if incomplete.
  if (!annotations?.["cloud.google.com/neg-status"]) {
    try {
      const requested: unknown = JSON.parse(annotations?.["cloud.google.com/neg"] ?? "null");
      if (
        requested &&
        typeof requested === "object" &&
        !Array.isArray(requested) &&
        Object.keys(requested).length === 1 &&
        "ingress" in requested &&
        requested.ingress === true
      ) {
        return switchDirectly();
      }
    } catch {
      // Malformed annotations take the existing fail-closed verification path.
    }
  }

  const key = resume?.label ?? `adapter-k8s.io/warm-${randomUUID().replaceAll("-", "")}`;
  const labelPath = `/metadata/labels/${key.replaceAll("/", "~1")}`;
  const overlap = overlapSelector(original, key);
  const labelled: Pod[] = [];
  // Keep an exact recovery snapshot on the Service if the process/Job is killed during
  // overlap. Both builds remain selected; operators can restore without guessing a
  // topology-changing rollback's original component or custom selector constraints.
  const recovery = resume
    ? verifyWarmup(resume, original, next, annotations, overlap)
    : JSON.stringify({ original, next, label: key });
  let stageUid: string | undefined;
  let stageRv: string | undefined;
  let stageSucceeded = false;
  const clearRecovery = () => {
    const expectedUid = resume?.uid ?? stageUid;
    return [
      ...(expectedUid ? [{ op: "test", path: "/metadata/uid", value: expectedUid }] : []),
      { op: "test", path: RECOVERY_PATH, value: recovery },
      { op: "remove", path: RECOVERY_PATH },
    ];
  };
  let overlapAttempted = false;
  let finalAttempted = false;
  let mayCleanLabels = !resume;
  const list = async (selector: Selector): Promise<Pod[]> => {
    const result = await execCapture(
      "kubectl",
      ["get", "pods", "-n", namespace, "-l", labelSelector(selector), "-o", "json"],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    );
    if (result.exitCode !== 0) throw new Error(`Could not list pods for ${service}`);
    const pods = JSON.parse(result.stdout).items as Pod[];
    if (!Array.isArray(pods) || pods.length > 1000)
      throw new Error("Invalid or excessive cutover pod set");
    return pods;
  };
  const ready = (pod: Pod) =>
    !pod.metadata.deletionTimestamp &&
    pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True");
  const cleanup = async () => {
    for (const pod of labelled) {
      const result = await execCapture(
        "kubectl",
        [
          "patch",
          "pod",
          pod.metadata.name,
          "-n",
          namespace,
          "--type=json",
          "-p",
          JSON.stringify([
            { op: "test", path: "/metadata/uid", value: pod.metadata.uid },
            { op: "test", path: labelPath, value: "1" },
            { op: "remove", path: labelPath },
          ]),
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (result.exitCode !== 0)
        console.warn(
          `  ! Could not remove temporary warm-up label from ${pod.metadata.name}; no Service selects it.`,
        );
    }
  };

  try {
    if (!projectId)
      throw new Error(
        `GKE Service ${service} requires a project identity for backend health verification`,
      );
    const backends = new GkeBackends(projectId);
    const status = JSON.parse(annotations?.["cloud.google.com/neg-status"] ?? "{}");
    const neg = status.network_endpoint_groups?.["3000"];
    assertSafeGcpResourceName(neg, "Service NEG name");
    // Discovery/authentication must succeed before admitting any new endpoints.
    const refs = await backends.discover(neg);
    if (!refs.length) throw new Error(`No load-balancer backend is attached to ${service}'s NEG`);
    const candidates = await list(next);
    const incoming = candidates.filter(ready);
    if (!incoming.length) throw new Error(`No ready incoming pods for ${service}`);
    const previous = await list(original);
    const outgoing = previous.filter(ready);
    if (
      resume &&
      (!outgoing.length ||
        incoming.length !== candidates.length ||
        previous.length !== outgoing.length ||
        [...outgoing, ...incoming].some((p) => p.metadata.labels?.[key] !== "1"))
    )
      throw new Error("Ready overlap pod set changed; preserve both builds for manual recovery");
    for (const pod of new Map(
      [...outgoing, ...incoming].map((p) => [p.metadata.uid, p]),
    ).values()) {
      assertSafeKubernetesObjectName(pod.metadata.name, "cutover pod name");
      if (typeof pod.metadata.uid !== "string" || !pod.metadata.uid || !isIP(pod.status.podIP))
        throw new Error("Invalid cutover pod identity");
      // Record before patching: a lost API response may still have applied the label.
      labelled.push(pod);
      if (resume) continue;
      const result = await execCapture(
        "kubectl",
        [
          "patch",
          "pod",
          pod.metadata.name,
          "-n",
          namespace,
          "--type=json",
          "-p",
          JSON.stringify([
            { op: "test", path: "/metadata/uid", value: pod.metadata.uid },
            { op: "add", path: labelPath, value: "1" },
          ]),
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (result.exitCode !== 0)
        throw new Error(`Could not label cutover pod ${pod.metadata.name}`);
    }
    console.log(`  → Warming GKE backends for ${service} with outgoing endpoints retained...`);
    // Reuse the exact labelled pods. A failed resume must leave the existing
    // overlap intact, including when discovery or health checks fail.
    if (!resume) {
      // Discovery and pod labelling can be slow. Recheck immediately before
      // the first mutation that can send traffic to the incoming revision.
      await opts.confirmRouting?.();
      // Read the live Service right before staging so the staging PATCH is fenced by
      // metadata.resourceVersion (and uid when present). If the staging PATCH later times
      // out with an ambiguous outcome, cleanup can prove no delayed staging PATCH can still
      // commit before stripping overlap pod labels (otherwise a late commit would leave the
      // Service selecting zero pods).
      const preStage = await execCapture(
        "kubectl",
        ["get", "service", service, "-n", namespace, "-o", "json"],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (preStage.exitCode !== 0) {
        throw new Error(`Could not read ${service} before staging GKE backend overlap`);
      }
      let liveBeforeStage: {
        metadata?: { uid?: unknown; resourceVersion?: unknown; annotations?: Selector };
        spec?: { selector?: Selector };
      };
      try {
        liveBeforeStage = JSON.parse(preStage.stdout);
      } catch {
        throw new Error(`Could not parse ${service} before staging GKE backend overlap`);
      }
      const liveSelector = liveBeforeStage.spec?.selector;
      if (
        !liveSelector ||
        !isDeepStrictEqual(liveSelector, original) ||
        unfinishedWarmup(service, liveSelector, liveBeforeStage.metadata?.annotations)
      ) {
        throw new Error(
          `Service ${service} changed concurrently before staging GKE backend overlap`,
        );
      }
      if (typeof liveBeforeStage.metadata?.uid === "string" && liveBeforeStage.metadata.uid) {
        stageUid = liveBeforeStage.metadata.uid;
      }
      if (
        typeof liveBeforeStage.metadata?.resourceVersion === "string" &&
        liveBeforeStage.metadata.resourceVersion
      ) {
        stageRv = liveBeforeStage.metadata.resourceVersion;
      }
      const stageExtra: { op: string; path: string; value?: string }[] = [
        ...(stageUid ? [{ op: "test", path: "/metadata/uid", value: stageUid }] : []),
        ...(stageRv ? [{ op: "test", path: "/metadata/resourceVersion", value: stageRv }] : []),
        ...(opts.undo ? [ownership] : []),
        { op: "add", path: RECOVERY_PATH, value: recovery },
      ];
      overlapAttempted = true;
      const staged = await replace(namespace, service, original, overlap, stageExtra);
      if (staged.exitCode !== 0)
        throw new Error(`Could not stage GKE backend overlap for ${service}`);
      stageSucceeded = true;
    }
    const deadline = Date.now() + WARMUP_MS;
    let healthySince: number | undefined;
    const checkIncoming = async () => {
      const all = await list(next);
      const live = all.filter(ready);
      if (
        (resume &&
          (all.length !== live.length ||
            live.length !== incoming.length ||
            live.some((p) => p.metadata.labels?.[key] !== "1"))) ||
        !incoming.every((p) =>
          live.some((l) => l.metadata.uid === p.metadata.uid && l.status.podIP === p.status.podIP),
        )
      )
        throw new Error(`Incoming pod set changed while warming ${service}; retry cutover`);
    };
    while (Date.now() < deadline) {
      await checkIncoming();
      let healthy = true;
      for (const ref of refs) {
        const ips = await backends.healthy(ref, neg);
        if (!incoming.every((p) => ips.has(p.status.podIP))) healthy = false;
      }
      if (healthy) healthySince ??= Date.now();
      else healthySince = undefined;
      // Health observed by the control plane precedes propagation to individual GFEs.
      // Keep old endpoints available throughout this consecutive healthy interval.
      if (healthySince !== undefined && Date.now() - healthySince >= STABLE_MS) {
        // GKE health reports IPs, not pod identities. A healthy result can arrive
        // after Kubernetes has already begun evicting a verified backend.
        if (resume) {
          await opts.confirmState?.();
          const current = await list(original);
          if (
            current.length !== outgoing.length ||
            !current.every(
              (p) =>
                ready(p) &&
                p.metadata.labels?.[key] === "1" &&
                outgoing.some(
                  (o) => o.metadata.uid === p.metadata.uid && o.status.podIP === p.status.podIP,
                ),
            )
          )
            throw new Error("Outgoing overlap pods changed during recovery");
        }
        await opts.confirmRouting?.();
        await checkIncoming();
        if (Date.now() >= deadline) break;
        finalAttempted = true;
        const result = await replace(namespace, service, overlap, next, [
          ...clearRecovery(),
          ownership,
        ]);
        if (result.exitCode !== 0)
          throw new Error(`Could not finish GKE selector cutover for ${service}`);
        await cleanup();
        return result;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    throw new Error(
      `GKE backend health for ${service} did not stabilize within ${WARMUP_MS / 1000}s`,
    );
  } catch (error) {
    let detail = error instanceof Error ? error.message : String(error);
    if (overlapAttempted || finalAttempted) {
      // A timed-out PATCH can have succeeded — or still be in flight at the API server.
      // Read back before restoring, fence any potentially in-flight staging PATCH by
      // advancing resourceVersion before stripping pod labels, and never overwrite a third
      // party's selector. Retain labels if recovery is uncertain.
      mayCleanLabels = false;
      const read = await execCapture(
        "kubectl",
        ["get", "service", service, "-n", namespace, "-o", "json"],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      );
      if (read.exitCode === 0) {
        try {
          const live = JSON.parse(read.stdout);
          const current = live.spec.selector as Selector;
          const equal = (a: Selector, b: Selector) =>
            Object.keys(a).length === Object.keys(b).length &&
            Object.entries(a).every(([k, v]) => b[k] === v);
          const expectedUid = resume?.uid ?? stageUid;
          const uidMatches = !expectedUid || live.metadata?.uid === expectedUid;
          // The final patch switches traffic and clears the marker atomically.
          // Once confirmed, switching straight back could select drained endpoints.
          // Never undo a matching destination reached by a different writer.
          if (
            finalAttempted &&
            equal(current, next) &&
            live.metadata?.annotations?.[WRITER] === opts.writer &&
            live.metadata &&
            uidMatches &&
            !unfinishedWarmup(service, current, live.metadata.annotations)
          ) {
            await cleanup();
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (resume) {
            mayCleanLabels = false;
          } else if (
            equal(current, original) &&
            !unfinishedWarmup(service, current, live.metadata?.annotations)
          ) {
            if (stageSucceeded) {
              // Staging already committed and another actor reverted overlap -> original;
              // any in-flight final PATCH tested selector === overlap and cannot commit here.
              mayCleanLabels = true;
            } else if (stageRv && uidMatches) {
              const liveRv =
                typeof live.metadata?.resourceVersion === "string" && live.metadata.resourceVersion
                  ? live.metadata.resourceVersion
                  : undefined;
              if (liveRv && liveRv !== stageRv) {
                // Service RV already advanced past the staging PATCH precondition, so a
                // delayed staging PATCH can never commit.
                mayCleanLabels = true;
              } else if (liveRv === stageRv) {
                // Service is still at stageRv, so a timed-out staging PATCH could still commit
                // later and select zero pods if we stripped labels now. Atomically advance
                // resourceVersion with a fence annotation before cleaning up labels.
                const fenced = await execCapture(
                  "kubectl",
                  [
                    "patch",
                    "service",
                    service,
                    "-n",
                    namespace,
                    "--type=json",
                    "--field-manager=helm",
                    "-p",
                    JSON.stringify([
                      { op: "test", path: "/spec/selector", value: original },
                      ...(stageUid ? [{ op: "test", path: "/metadata/uid", value: stageUid }] : []),
                      { op: "test", path: "/metadata/resourceVersion", value: stageRv },
                      { op: "add", path: FENCE_PATH, value: key },
                    ]),
                  ],
                  { timeoutMs: EXEC_TIMEOUTS.kubectl },
                );
                if (fenced.exitCode === 0) {
                  mayCleanLabels = true;
                } else {
                  // Fence failed (e.g. delayed staging PATCH committed right before fence, or
                  // fence timed out). Re-read once to resolve safely.
                  const reRead = await execCapture(
                    "kubectl",
                    ["get", "service", service, "-n", namespace, "-o", "json"],
                    { timeoutMs: EXEC_TIMEOUTS.kubectl },
                  );
                  if (reRead.exitCode === 0) {
                    try {
                      const reLive = JSON.parse(reRead.stdout);
                      const reCurrent = reLive.spec.selector as Selector;
                      const reRv =
                        typeof reLive.metadata?.resourceVersion === "string" &&
                        reLive.metadata.resourceVersion
                          ? reLive.metadata.resourceVersion
                          : undefined;
                      const reUidMatches = !stageUid || reLive.metadata?.uid === stageUid;
                      if (equal(reCurrent, overlap) && reUidMatches) {
                        mayCleanLabels =
                          (await replace(namespace, service, reCurrent, original, clearRecovery()))
                            .exitCode === 0;
                      } else if (
                        equal(reCurrent, original) &&
                        reUidMatches &&
                        !unfinishedWarmup(service, reCurrent, reLive.metadata?.annotations) &&
                        reRv &&
                        reRv !== stageRv
                      ) {
                        mayCleanLabels = true;
                      }
                    } catch {
                      /* Preserve labels if fence readback cannot be parsed. */
                    }
                  }
                }
              }
            }
          } else if (equal(current, overlap) && uidMatches) {
            mayCleanLabels =
              (await replace(namespace, service, current, original, clearRecovery())).exitCode ===
              0;
          }
        } catch {
          /* Preserve the overlap if the live selector cannot be established. */
        }
      }
      if (!mayCleanLabels)
        detail += `; could not restore ${service}'s selector, leaving warm-up labels and both builds in place`;
    }
    if (mayCleanLabels) await cleanup();
    return {
      exitCode: 1,
      stdout: "",
      stderr: detail,
      uncertain: !mayCleanLabels && (overlapAttempted || finalAttempted),
    };
  }
}
