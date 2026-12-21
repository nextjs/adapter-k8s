// tests/next-runtime/action-redirect-guard.test.ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  installActionRedirectGuard,
  MAX_ACTION_REDIRECTS,
  wrapFetchWithActionRedirectGuard,
} from "../../src/next-runtime/action-redirect-guard.js";

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; origin: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

const serversToClose: Server[] = [];
const originalGlobalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalGlobalFetch;
  while (serversToClose.length > 0) {
    await closeServer(serversToClose.pop()!);
  }
});

describe("action-redirect-guard (GHSA-4f2j-f7g9-g3gf)", () => {
  it("follows same-origin redirects up to 5 hops and stops after 5 hops", async () => {
    const seenPaths: string[] = [];
    const seenTokens: Array<string | undefined> = [];
    const { server, origin } = await startServer((req, res) => {
      const url = new URL(req.url!, origin);
      seenPaths.push(url.pathname);
      seenTokens.push(
        typeof req.headers["x-next-revalidate-tag-token"] === "string"
          ? req.headers["x-next-revalidate-tag-token"]
          : undefined,
      );
      if (url.pathname === "/hop-0") {
        res.writeHead(307, { location: "/hop-1" });
        res.end("unused body 0");
      } else if (url.pathname === "/hop-1") {
        res.writeHead(302, { location: `${origin}/hop-2` });
        res.end("unused body 1");
      } else if (url.pathname === "/hop-2") {
        res.writeHead(200, { "content-type": "text/x-component" });
        res.end("ok-rsc");
      } else if (url.pathname.startsWith("/chain/")) {
        const n = Number(url.pathname.slice("/chain/".length));
        res.writeHead(302, { location: `/chain/${n + 1}` });
        res.end(`redirect ${n}`);
      } else {
        res.writeHead(404);
        res.end("not found");
      }
    });
    serversToClose.push(server);

    const guardedFetch = wrapFetchWithActionRedirectGuard(globalThis.fetch);
    const res = await guardedFetch(new URL(`${origin}/hop-0`), {
      method: "GET",
      headers: {
        "x-next-revalidate-tag-token": "secret-preview-id",
        cookie: "session=abc",
      },
      next: { internal: 1 },
    } as RequestInit);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok-rsc");
    expect(seenPaths).toEqual(["/hop-0", "/hop-1", "/hop-2"]);
    expect(seenTokens).toEqual(["secret-preview-id", "secret-preview-id", "secret-preview-id"]);

    // Infinite same-origin loop must stop after MAX_ACTION_REDIRECTS (5) hops
    seenPaths.length = 0;
    const loopRes = await guardedFetch(new URL(`${origin}/chain/0`), {
      method: "GET",
      next: { internal: 1 },
    } as RequestInit);
    expect(loopRes.status).toBe(302);
    expect(loopRes.headers.get("location")).toBe(`/chain/${MAX_ACTION_REDIRECTS + 1}`);
    expect(seenPaths.length).toBe(MAX_ACTION_REDIRECTS + 1);
    await loopRes.body?.cancel();
  });

  it("stops on cross-origin redirect without leaking x-next-revalidate-tag-token or cookies", async () => {
    const attackerReceivedHeaders: Array<IncomingMessage["headers"]> = [];
    const attacker = await startServer((req, res) => {
      attackerReceivedHeaders.push(req.headers);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pwned");
    });
    serversToClose.push(attacker.server);

    const app = await startServer((req, res) => {
      if (req.url === "/action-target") {
        res.writeHead(307, { location: `${attacker.origin}/steal` });
        res.end("redirecting externally");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    serversToClose.push(app.server);

    const guardedFetch = wrapFetchWithActionRedirectGuard(globalThis.fetch);
    const res = await guardedFetch(new URL(`${app.origin}/action-target`), {
      method: "GET",
      headers: {
        "x-next-revalidate-tag-token": "top-secret-preview-mode-id",
        "x-next-revalidated-tags": "private-tag",
        cookie: "auth=secret-cookie",
      },
      next: { internal: 1 },
    } as RequestInit);

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(`${attacker.origin}/steal`);
    expect(attackerReceivedHeaders).toHaveLength(0);
    await res.body?.cancel();
  });

  it("cancels unused intermediate redirect response bodies before following the next hop", async () => {
    const cancelled: string[] = [];
    let callCount = 0;
    const fakeBaseFetch: typeof fetch = async (input, init) => {
      callCount++;
      expect(init?.redirect).toBe("manual");
      const url = input instanceof URL ? input.href : String(input);
      if (url.endsWith("/step1")) {
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled.push("step1");
          },
        });
        return new Response(body, { status: 302, headers: { location: "/step2" } });
      }
      return new Response("final", { status: 200 });
    };

    const guardedFetch = wrapFetchWithActionRedirectGuard(fakeBaseFetch);
    const res = await guardedFetch(new URL("http://127.0.0.1:3000/step1"), {
      method: "GET",
      next: { internal: 1 },
    } as RequestInit);
    expect(callCount).toBe(2);
    expect(await res.text()).toBe("final");
    expect(cancelled).toEqual(["step1"]);
  });

  it("is a no-op when redirect is already set (Next 16.5.2+) and leaves non-internal fetch untouched", async () => {
    const external = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("external-ok");
    });
    serversToClose.push(external.server);

    const app = await startServer((_req, res) => {
      res.writeHead(302, { location: `${external.origin}/landed` });
      res.end();
    });
    serversToClose.push(app.server);

    const guardedFetch = wrapFetchWithActionRedirectGuard(globalThis.fetch);

    // Non-internal fetch follows cross-origin redirect normally
    const normalRes = await guardedFetch(`${app.origin}/go`);
    expect(normalRes.status).toBe(200);
    expect(await normalRes.text()).toBe("external-ok");

    // Next 16.5.2+ internal fetch that sets redirect: "manual" passes straight through
    let observedInit: RequestInit | undefined;
    const spyBaseFetch: typeof fetch = async (_input, init) => {
      observedInit = init;
      return new Response(null, { status: 302, headers: { location: "/same-origin" } });
    };
    const spyGuarded = wrapFetchWithActionRedirectGuard(spyBaseFetch);
    const manualRes = await spyGuarded(new URL("http://127.0.0.1:3000/start"), {
      method: "GET",
      redirect: "manual",
      next: { internal: 1 },
    } as RequestInit);
    expect(manualRes.status).toBe(302);
    expect(observedInit?.redirect).toBe("manual");

    // Internal POST (action forwarding) is untouched even without redirect specified
    let postCalls = 0;
    const postBaseFetch: typeof fetch = async () => {
      postCalls++;
      return new Response(null, { status: 307, headers: { location: "/other" } });
    };
    const postGuarded = wrapFetchWithActionRedirectGuard(postBaseFetch);
    const postRes = await postGuarded(new URL("http://127.0.0.1:3000/action"), {
      method: "POST",
      next: { internal: 1 },
    } as RequestInit);
    expect(postCalls).toBe(1);
    expect(postRes.status).toBe(307);
  });

  it("installActionRedirectGuard() is idempotent on globalThis.fetch", () => {
    installActionRedirectGuard();
    const first = globalThis.fetch;
    expect(first).not.toBe(originalGlobalFetch);
    installActionRedirectGuard();
    expect(globalThis.fetch).toBe(first);
  });
});
