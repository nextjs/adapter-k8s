// src/cli/cdn-invalidate.ts
import { invalidationRequested } from "./build-policy.js";
import { isIP } from "node:net";
import { sanitizeForTerminal } from "./terminal.js";
import { EXEC_TIMEOUTS } from "./exec.js";
import { RECORDED_CDN_TAG_PATTERN } from "../cdn-tags.js";
import {
  assertSafeGcpResourceName,
  assertSafeProjectId,
  assertSafeReleaseName,
} from "../emit/templates/utils.js";

export type Runner = (
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

// The synchronous `invalidate-cdn-cache` waits on Google's long-running operation; a
// wedged operation previously hung the whole deploy (no timeout existed anywhere). Cap
// it generously — invalidation normally completes in well under a minute.
const CDN_INVALIDATE_TIMEOUT_MS = 10 * 60 * 1000;

const basename = (s: string): string => s.trim().split("/").pop() ?? "";
const okOut = (r: { exitCode: number; stdout: string }): string =>
  r.exitCode === 0 ? r.stdout.trim() : "";

const COMPUTE_BASE = "https://compute.googleapis.com/compute/v1";
const OPERATION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

async function fetchMetadataAccessToken(): Promise<string> {
  const response = await fetch(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    {
      headers: { "Metadata-Flavor": "Google" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) {
    throw new Error(`GKE metadata server token request failed (HTTP ${response.status})`);
  }
  const body = (await response.json()) as { access_token?: unknown };
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new Error("GKE metadata server returned an empty access token");
  }
  return body.access_token;
}

async function computeRequest(
  token: string,
  url: string,
  init: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number } = {},
): Promise<{
  ok: boolean;
  status: number;
  body: Record<string, unknown> | null;
  errorText: string;
}> {
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
  });
  const text = await response.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    const json = JSON.parse(text);
    if (json && typeof json === "object" && !Array.isArray(json)) {
      parsed = json as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const apiMessage =
      typeof (parsed?.error as { message?: unknown } | undefined)?.message === "string"
        ? (parsed!.error as { message: string }).message
        : text.trim();
    return {
      ok: false,
      status: response.status,
      body: parsed,
      errorText: apiMessage ? `HTTP ${response.status}: ${apiMessage}` : `HTTP ${response.status}`,
    };
  }
  return { ok: true, status: response.status, body: parsed, errorText: "" };
}

/**
 * In-cluster REST + GKE Workload Identity equivalent of `resolveCdnUrlMaps`.
 * The cutover Job image ships Node + kubectl without `gcloud`, so it discovers
 * url-maps directly from the Compute Engine REST API using the pod's Workload Identity.
 */
export async function resolveCdnUrlMapsRest(
  projectId: string,
  releaseName: string,
  token: string,
  log?: (message: string) => void,
): Promise<string[]> {
  assertSafeProjectId(projectId);
  assertSafeReleaseName(releaseName);
  const addressRes = await computeRequest(
    token,
    `${COMPUTE_BASE}/projects/${projectId}/global/addresses/${releaseName}-ip`,
  );
  if (!addressRes.ok) {
    log?.(
      `  ! CDN REST address lookup failed (${sanitizeForTerminal(addressRes.errorText).slice(0, 200)})`,
    );
    return [];
  }
  const ip = typeof addressRes.body?.address === "string" ? addressRes.body.address.trim() : "";
  if (!ip || isIP(ip) === 0) return [];

  const targets: string[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 50; page++) {
    const query =
      `?filter=${encodeURIComponent(`IPAddress = "${ip}"`)}` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
    const frRes = await computeRequest(
      token,
      `${COMPUTE_BASE}/projects/${projectId}/global/forwardingRules${query}`,
    );
    if (!frRes.ok) {
      log?.(
        `  ! CDN REST forwarding-rules lookup failed (${sanitizeForTerminal(frRes.errorText).slice(0, 200)})`,
      );
      return [];
    }
    const items = Array.isArray(frRes.body?.items)
      ? (frRes.body!.items as Array<{ target?: unknown }>)
      : [];
    for (const item of items) {
      if (typeof item?.target === "string" && item.target.trim()) {
        targets.push(item.target.trim());
      }
    }
    pageToken =
      typeof frRes.body?.nextPageToken === "string" && frRes.body.nextPageToken
        ? frRes.body.nextPageToken
        : undefined;
    if (!pageToken) break;
  }

  const urlMaps: string[] = [];
  for (const target of targets) {
    let targetUrl: URL;
    try {
      targetUrl = new URL(target);
    } catch {
      continue;
    }
    if (
      targetUrl.origin !== "https://www.googleapis.com" &&
      targetUrl.origin !== "https://compute.googleapis.com"
    ) {
      continue;
    }
    const match =
      /^\/compute\/v1\/projects\/([^/]+)\/global\/(targetHttpsProxies|targetHttpProxies)\/([^/]+)$/.exec(
        targetUrl.pathname,
      );
    if (!match || match[1] !== projectId) continue;
    const [, , proxyKind, proxyName] = match;
    try {
      assertSafeGcpResourceName(proxyName, "target proxy name");
    } catch {
      continue;
    }
    const proxyRes = await computeRequest(
      token,
      `${COMPUTE_BASE}/projects/${projectId}/global/${proxyKind}/${proxyName}`,
    );
    const urlMapUrl = typeof proxyRes.body?.urlMap === "string" ? proxyRes.body.urlMap.trim() : "";
    if (!proxyRes.ok || !urlMapUrl) continue;
    const urlMapName = basename(urlMapUrl);
    try {
      assertSafeGcpResourceName(urlMapName, "url-map name");
    } catch {
      continue;
    }
    if (!urlMaps.includes(urlMapName)) urlMaps.push(urlMapName);
  }
  return urlMaps;
}

async function invalidateUrlMapRest(opts: {
  projectId: string;
  urlMap: string;
  recordedTag?: string | undefined;
  /** A durable decision takes precedence over a possibly unrelated checkout. */
  invalidationEnabled?: boolean | undefined;
  token: string;
  pollIntervalMs?: number | undefined;
}): Promise<{ ok: boolean; error: string }> {
  const { projectId, urlMap, recordedTag, token } = opts;
  assertSafeProjectId(projectId);
  assertSafeGcpResourceName(urlMap, "url-map name");
  const start = await computeRequest(
    token,
    `${COMPUTE_BASE}/projects/${projectId}/global/urlMaps/${urlMap}/invalidateCache`,
    {
      method: "POST",
      body: recordedTag ? { cacheTags: [recordedTag] } : { path: "/*" },
    },
  );
  if (!start.ok) return { ok: false, error: start.errorText };
  const opName = typeof start.body?.name === "string" ? start.body.name : "";
  const initialStatus = typeof start.body?.status === "string" ? start.body.status : "";
  const extractOpError = (body: Record<string, unknown> | null): string | null => {
    const err = body?.error as { errors?: Array<{ code?: string; message?: string }> } | undefined;
    if (!err?.errors?.length) return null;
    return err.errors.map((e) => e.message || e.code || "operation failed").join("; ");
  };
  if (initialStatus === "DONE") {
    const opErr = extractOpError(start.body);
    return opErr ? { ok: false, error: opErr } : { ok: true, error: "" };
  }
  if (!opName || !OPERATION_NAME_RE.test(opName)) {
    return { ok: true, error: "" };
  }
  const deadline = Date.now() + CDN_INVALIDATE_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;
  while (Date.now() < deadline) {
    const poll = await computeRequest(
      token,
      `${COMPUTE_BASE}/projects/${projectId}/global/operations/${encodeURIComponent(opName)}`,
    );
    if (!poll.ok) return { ok: false, error: poll.errorText };
    if (poll.body?.status === "DONE") {
      const opErr = extractOpError(poll.body);
      return opErr ? { ok: false, error: opErr } : { ok: true, error: "" };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
  }
  return { ok: false, error: `operation ${opName} did not complete within 10 minutes` };
}

/**
 * Resolve EVERY Cloud CDN url-map that serves the release, deterministically from the
 * release's reserved static IP (never name-matching — the same anti-collision rule as
 * route-ext-update-job): IP → forwarding rules → target proxies → url-maps. Every gcloud
 * call's exitCode is checked, and an unrecognized proxy target type is skipped rather
 * than guessed. Returns the distinct url-map names (empty when nothing could be
 * resolved; the caller warns and skips — non-fatal).
 *
 * N27: this used to `return` on the FIRST url-map it found. `forwarding-rules list`
 * ordering is unspecified, and the chart provisions BOTH an http:80 and an https:443
 * forwarding rule on the same IP with different route sets (gateway.ts, plus a separate
 * `<release>-http-redirect` HTTPRoute). So a cutover could purge the redirect-only map,
 * report success, and leave every stale entry on the real map serving — the same class as
 * the M13 stale-apex incident this function exists for. Invalidate all of them.
 */
export async function resolveCdnUrlMaps(
  projectId: string,
  releaseName: string,
  run: Runner,
): Promise<string[]> {
  const ip = okOut(
    await run(
      "gcloud",
      [
        "compute",
        "addresses",
        "describe",
        `${releaseName}-ip`,
        "--global",
        `--project=${projectId}`,
        "--format=value(address)",
      ],
      { timeoutMs: EXEC_TIMEOUTS.kubectl },
    ),
  );
  if (!ip) return [];

  const frRes = await run(
    "gcloud",
    [
      "compute",
      "forwarding-rules",
      "list",
      `--project=${projectId}`,
      `--filter=IPAddress=${ip}`,
      "--format=value(target)",
    ],
    { timeoutMs: EXEC_TIMEOUTS.kubectl },
  );
  if (frRes.exitCode !== 0) return [];

  const targets = frRes.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const urlMaps: string[] = [];
  for (const target of targets) {
    const kind = target.includes("targetHttpsProxies")
      ? "target-https-proxies"
      : target.includes("targetHttpProxies")
        ? "target-http-proxies"
        : null;
    if (!kind) continue; // unknown target type — do not guess
    const urlMap = okOut(
      await run(
        "gcloud",
        [
          "compute",
          kind,
          "describe",
          basename(target),
          "--global",
          `--project=${projectId}`,
          "--format=value(urlMap)",
        ],
        { timeoutMs: EXEC_TIMEOUTS.kubectl },
      ),
    );
    if (!urlMap) continue; // this proxy is unreadable — keep going, the others still matter
    const name = basename(urlMap);
    if (name && !urlMaps.includes(name)) urlMaps.push(name);
  }
  return urlMaps;
}

/**
 * Invalidate the Cloud CDN entries for `buildId` (the OUTGOING build on a cutover or
 * rollback) so its stale content stops serving. One synchronous call — waits for Google's
 * operation to complete (no `--async`). Best-effort and non-fatal: any failure logs and returns.
 * Skips when there is no outgoing build, when `cdn-invalidation.json` opts out
 * (`invalidateOnDeploy: false`), or when the url-map can't be resolved. A missing OR malformed
 * sidecar defaults to ON — an enabled feature is never silently disabled.
 *
 * M13 (2026-07-22 stale-apex incident): the outgoing build's cache entries were stamped by
 * ITS pool-server, built under whatever adapter version existed at ITS deploy. Re-deriving
 * the tag from the CURRENT code silently misses entries whenever the derivation changed, and
 * can never touch entries the older pool-server did not tag at all (the incident: prerendered
 * `/` cached untagged with `s-maxage=31536000` sailed through a correctly-computed tag
 * invalidation). So `recordedTag` — read from deploy state, written when the outgoing build
 * went out — is the ONLY tag ever used. With no recorded tag (build predates recording, so
 * its entries have unknown or no tags), fall back to a full `--path=/*` purge: coarser, but
 * the only selector that reaches those entries. The wildcard also drops the incoming build's
 * seconds-old entries — harmless, they refill on the next request.
 */
export async function invalidateCdnBuildTag(opts: {
  projectId: string;
  releaseName: string;
  outputDir: string;
  buildId: string | undefined;
  /** Cache-Tag recorded in deploy state at the outgoing build's deploy (M13). */
  recordedTag?: string | undefined;
  /** A durable decision takes precedence over a possibly unrelated checkout. */
  invalidationEnabled?: boolean | undefined;
  /**
   * Use the Compute Engine REST API + GKE Workload Identity metadata server instead of
   * shelling out to `gcloud` (the in-cluster cutover Job does not install `gcloud`).
   * Defaults to false so CLI runs inside Kubernetes-hosted CI runners continue using `gcloud`;
   * the in-cluster cutover Job enables this explicitly via `stateStore === "cluster-only"`.
   */
  useRestApi?: boolean;
  /** Operation poll interval for REST invalidation (ms; exposed for tests). */
  restPollIntervalMs?: number;
  run: Runner;
  log: (message: string) => void;
}): Promise<void> {
  if (!opts.buildId) return; // no outgoing build (e.g. first deploy)

  if (!(opts.invalidationEnabled ?? invalidationRequested(opts.outputDir))) return;

  const useRestApi = opts.useRestApi === true;
  let restToken: string | undefined;
  let urlMaps: string[];
  if (useRestApi) {
    restToken = await fetchMetadataAccessToken();
    urlMaps = await resolveCdnUrlMapsRest(opts.projectId, opts.releaseName, restToken, opts.log);
  } else {
    urlMaps = await resolveCdnUrlMaps(opts.projectId, opts.releaseName, opts.run);
  }
  if (urlMaps.length === 0) {
    opts.log(
      "  ! CDN invalidation skipped: could not resolve ANY url-map behind the release IP " +
        "(non-fatal) — the outgoing build's cached entries keep serving until their TTL",
    );
    return;
  }

  // Validate at the point of consumption: the recorded tag comes from state.json / the
  // cluster ConfigMap and reaches gcloud argv (and Cloud CDN's comma-delimited --tags).
  // A malformed value is treated as "not recorded" — full purge — never spliced in.
  if (opts.recordedTag !== undefined && !RECORDED_CDN_TAG_PATTERN.test(opts.recordedTag)) {
    opts.log(`  ! Recorded CDN tag for outgoing build is malformed — falling back to a full purge`);
  }
  const recordedTag =
    opts.recordedTag !== undefined && RECORDED_CDN_TAG_PATTERN.test(opts.recordedTag)
      ? opts.recordedTag
      : undefined;
  // N27: every url-map behind the release IP, not just the first one found.
  let failures = 0;
  for (const urlMap of urlMaps) {
    opts.log(
      recordedTag
        ? `  → Invalidating CDN cache for outgoing build (tag ${recordedTag}) on ${urlMap}...`
        : `  → Invalidating CDN cache for outgoing build (no recorded tag — full purge ` +
            `--path=/*) on ${urlMap}...`,
    );
    if (useRestApi && restToken) {
      const res = await invalidateUrlMapRest({
        projectId: opts.projectId,
        urlMap,
        recordedTag,
        token: restToken,
        pollIntervalMs: opts.restPollIntervalMs,
      });
      if (!res.ok) {
        failures++;
        opts.log(
          `  ! CDN invalidation failed for ${urlMap} (non-fatal; TTL self-heals): ` +
            `${sanitizeForTerminal(res.error).slice(0, 200)}`,
        );
      }
      continue;
    }
    const r = await opts.run(
      "gcloud",
      [
        "compute",
        "url-maps",
        "invalidate-cdn-cache",
        urlMap,
        // M13: recorded tag when we have one (precise, cheap); otherwise the outgoing
        // build's entries carry unknown/no tags and only a path wildcard reaches them.
        recordedTag ? `--tags=${recordedTag}` : "--path=/*",
        "--global",
        `--project=${opts.projectId}`,
      ], // no --async: wait for the operation to complete
      { timeoutMs: CDN_INVALIDATE_TIMEOUT_MS },
    );
    if (r.exitCode !== 0) {
      failures++;
      opts.log(
        // L14: gcloud stderr echoes request-derived text, so it is externally influenced.
        // Truncation bounds the length; only the sanitizer removes the escapes.
        `  ! CDN invalidation failed for ${urlMap} (non-fatal; TTL self-heals): ` +
          `${sanitizeForTerminal(r.stderr.trim()).slice(0, 200)}`,
      );
    }
  }
  if (failures === 0) {
    opts.log(
      `  → CDN cache invalidation complete ✓ (${urlMaps.length} url-map${urlMaps.length === 1 ? "" : "s"})`,
    );
  }
}
