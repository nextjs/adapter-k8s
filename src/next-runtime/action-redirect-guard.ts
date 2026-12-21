// src/next-runtime/action-redirect-guard.ts
//
// GHSA-4f2j-f7g9-g3gf: In Next.js 16.3.8–16.5.1, `action-handler.js` fetches the target of an
// internal Server Action redirect with:
//   fetch(fetchUrl, { method: "GET", headers: forwardedHeaders, next: { internal: 1 } })
// omitting `redirect: "manual"`. Because `forwardedHeaders` carries `x-next-revalidate-tag-token`
// (the build's `previewModeId`), `x-next-revalidated-tags`, cookies, and request headers, undici's
// default `redirect: "follow"` can follow a cross-origin 3xx response and leak private headers
// (notably `x-next-revalidate-tag-token`, which undici does not strip cross-origin) to an external
// host.
//
// Next 16.5.2 fixes this by setting `redirect: "manual"` and following only same-origin redirects
// up to 5 hops. This guard patches `globalThis.fetch` idempotently at pool startup so older Next
// 16.3.8–16.5.1 builds get the same protection while Next 16.5.2+ (which sets `redirect: "manual"`)
// and all non-internal `fetch` calls pass through completely untouched.

export const MAX_ACTION_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ACTION_REDIRECT_GUARD_INSTALLED = Symbol.for("adapter-k8s.actionRedirectGuardInstalled");

type NextFetchInit = RequestInit & {
  next?: {
    internal?: unknown;
    [key: string]: unknown;
  };
};

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

function isVulnerableActionRedirectFetch(input: FetchInput, init: FetchInit | undefined): boolean {
  if (!init || typeof init !== "object") return false;
  const nextInit = init as NextFetchInit;
  if (nextInit.next?.internal !== 1) return false;
  // Next 16.5.2+ sets `redirect: "manual"` itself — stay a transparent no-op.
  if (nextInit.redirect !== undefined) return false;
  const method = (
    nextInit.method ?? (input instanceof Request ? input.method : "GET")
  ).toUpperCase();
  return method === "GET";
}

function parseHttpUrl(input: FetchInput): URL | null {
  try {
    const raw = input instanceof URL ? input.href : input instanceof Request ? input.url : input;
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Wrap a `fetch` implementation so Next.js < 16.5.2 internal Server Action redirect fetches
 * (`next: { internal: 1 }`, `method: "GET"`, `redirect: undefined`) never follow redirects off
 * their initial origin, cap same-origin hops at 5, and cancel unused intermediate redirect bodies.
 */
export function wrapFetchWithActionRedirectGuard(baseFetch: typeof fetch): typeof fetch {
  if ((baseFetch as unknown as Record<symbol, unknown>)[ACTION_REDIRECT_GUARD_INSTALLED]) {
    return baseFetch;
  }

  const guardedFetch: typeof fetch = async function fetch(
    input: FetchInput,
    init?: FetchInit,
  ): Promise<Response> {
    if (!isVulnerableActionRedirectFetch(input, init)) {
      return baseFetch(input, init);
    }

    const initialUrl = parseHttpUrl(input);
    if (!initialUrl) {
      return baseFetch(input, init);
    }

    const allowedOrigin = initialUrl.origin;
    let currentUrl = initialUrl;

    for (let hop = 0; ; hop++) {
      let response: Response;
      if (input instanceof Request) {
        const hopReq = new Request(currentUrl, {
          method: "GET",
          headers: init?.headers ?? input.headers,
          signal: init?.signal ?? input.signal,
          redirect: "manual",
        });
        response = await baseFetch(hopReq, { ...init, redirect: "manual" });
      } else {
        response = await baseFetch(currentUrl, { ...init, redirect: "manual" });
      }

      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }

      const location = response.headers.get("location");
      if (!location) {
        return response;
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        return response;
      }

      // Stop before following any cross-origin, non-HTTP(S), or credential-bearing redirect so
      // private headers (x-next-revalidate-tag-token, cookies, auth) never leave the initial
      // origin and `new Request(nextUrl)` / undici `fetch` cannot throw on embedded userinfo.
      if (
        (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") ||
        nextUrl.origin !== allowedOrigin ||
        nextUrl.username !== "" ||
        nextUrl.password !== ""
      ) {
        return response;
      }

      if (hop >= MAX_ACTION_REDIRECTS) {
        return response;
      }

      // Release the unused intermediate 3xx response body before opening the next hop.
      void response.body?.cancel().catch(() => {});
      currentUrl = nextUrl;
    }
  };

  Object.defineProperty(guardedFetch, ACTION_REDIRECT_GUARD_INSTALLED, {
    value: true,
    enumerable: false,
  });
  return guardedFetch;
}

/**
 * Idempotently install the GHSA-4f2j-f7g9-g3gf Server Action redirect guard on `globalThis.fetch`.
 * Invoke at pool startup before Next route modules load and run `patchFetch`, so Next's patched
 * fetcher delegates to this guarded base implementation.
 */
export function installActionRedirectGuard(): void {
  if (typeof globalThis.fetch !== "function") return;
  globalThis.fetch = wrapFetchWithActionRedirectGuard(globalThis.fetch);
}
