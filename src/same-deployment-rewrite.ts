// src/same-deployment-rewrite.ts
import type { RoutingManifest } from "./types.js";

/**
 * N12. Pages Router clients read middleware rewrite metadata from `x-nextjs-rewrite`.
 * `next start` puts the PUBLIC PAGE path there, NOT a `/_next/data/<buildId>/….json` URL:
 * router-server strips the data prefix before middleware runs (server/lib/router-utils/
 * resolve-routes.ts, `middleware_next_data`), so NextURL.buildId is empty when
 * server/web/adapter.ts serializes the destination — verified against `next start`
 * 16.3.0-canary.84 for concrete pages (`/target`), dynamic pages (`/from-middleware`)
 * and app (`/headers`) destinations alike.
 *
 * This is not cosmetic: the client copies the value verbatim into `routeInfo.resolvedAs`
 * (getMiddlewareData → getRouteInfo) and `_bfl()` tests resolvedAs against the
 * client-router filter to decide whether the destination is an App Router route needing a
 * HARD navigation. A data-URL value is never in that filter, so a Pages→App middleware
 * rewrite soft-navigated to the Pages match and rendered the wrong router's page.
 */
export function pagesRewriteSignalPath(
  target: URL,
  manifest: Pick<RoutingManifest, "basePath">,
): string {
  let pagePath = target.pathname;
  if (
    manifest.basePath &&
    (pagePath === manifest.basePath || pagePath.startsWith(`${manifest.basePath}/`))
  ) {
    pagePath = pagePath.slice(manifest.basePath.length) || "/";
  }
  if (pagePath !== "/" && pagePath.endsWith("/")) pagePath = pagePath.slice(0, -1);
  return `${pagePath === "/" ? manifest.basePath || "/" : `${manifest.basePath}${pagePath}`}${target.search}`;
}

/**
 * Determine whether a rewrite destination reported as `externalRewrite` by `@next/routing`
 * (which happens for full-URL config rewrites targeting the app's own origin and for
 * loopback-alias middleware rewrites like `localhost` <-> `127.0.0.1`) is actually a
 * same-deployment internal routing continuation rather than an outbound HTTP proxy hop.
 *
 * Shared by both resolvers (`pool-server/resolve.ts` and `routing-service/handler.ts`) so
 * Phase 1 and Phase 2 agree on internal vs external rewrites.
 */
export function isSameDeploymentRewrite(requestUrl: URL, rewriteUrl: URL): boolean {
  if (requestUrl.origin === rewriteUrl.origin) return true;
  const loopback = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  const effectivePort = (url: URL) =>
    url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");
  return (
    requestUrl.protocol === rewriteUrl.protocol &&
    effectivePort(requestUrl) === effectivePort(rewriteUrl) &&
    loopback.has(requestUrl.hostname) &&
    loopback.has(rewriteUrl.hostname)
  );
}
