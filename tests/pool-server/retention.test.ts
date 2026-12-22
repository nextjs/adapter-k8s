import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRetentionReader, signRetention, type RetainedBuild } from "../../src/retention.js";
import { proxyRetainedBuild } from "../../src/pool-server/retention.js";

const action = "a".repeat(40);
const servers: Server[] = [];
const dirs: string[] = [];
async function listen(server: Server) {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(mode: "valid" | "expired" | "tampered" = "valid", reset = false) {
  let invocations = 0;
  let body = "";
  let headers: Record<string, unknown> = {};
  const old = await listen(
    createServer(async (req, res) => {
      headers = req.headers;
      // This models the old build's full middleware door, not a trusted handler hop.
      if (req.headers.cookie !== "auth=yes") {
        res.writeHead(403);
        res.end("denied");
        return;
      }
      for await (const chunk of req) body += chunk;
      invocations++;
      if (reset) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, {
        "set-cookie": ["first=1", "second=2"],
        "cache-control": "public, max-age=3600",
      });
      res.write("old:");
      res.end(body || "asset");
    }),
  );
  const common = {
    defaultPool: "default",
    pools: ["default"],
    gracePeriodSeconds: 300,
    assets: [],
    actions: [],
    origin: old,
    expiresAt: Date.now() + 30_000,
  };
  const builds: RetainedBuild[] = [
    { ...common, buildId: "new", deploymentId: "new" },
    {
      ...common,
      buildId: "old",
      deploymentId: "old",
      assets: ["/_next/static/immutable/chunks/old.js"],
      actions: [action],
      expiresAt: mode === "expired" ? Date.now() - 1 : common.expiresAt,
    },
  ];
  const root = await mkdtemp(path.join(tmpdir(), "retention-test-"));
  dirs.push(root);
  const file = path.join(root, "index.json");
  const signed = signRetention(builds, "test-secret");
  if (mode === "tampered")
    signed.payload = signed.payload.replace('"buildId":"old"', '"buildId":"evil"');
  await writeFile(file, JSON.stringify({ new: signed }));
  const read = createRetentionReader({ file, secret: "test-secret", buildId: "new" });
  const origin = await listen(
    createServer(async (req, res) => {
      const selected = await read(
        new URL(req.url!, "http://local"),
        req.method!,
        req.headers["x-deployment-id"] as string,
        req.headers["next-action"] as string,
      );
      if (selected) await proxyRetainedBuild(req, res, selected.origin);
      else {
        res.writeHead(404);
        res.end("current build miss");
      }
    }),
  );
  return { origin, facts: () => ({ invocations, body, headers }) };
}

describe("retained build HTTP boundary", () => {
  it("coalesces concurrent index reads without dropping eligible requests", async () => {
    const { origin, facts } = await fixture();
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        fetch(origin + "/_next/static/immutable/chunks/old.js", {
          headers: { cookie: "auth=yes" },
        }),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual(Array(20).fill(200));
    await Promise.all(responses.map((response) => response.text()));
    expect(facts().invocations).toBe(20);
  });

  it("enforces the signed deadline on a previously used index", async () => {
    const { origin, facts } = await fixture();
    const response = await fetch(origin + "/_next/static/immutable/chunks/old.js", {
      headers: { cookie: "auth=yes" },
    });
    expect(response.status).toBe(200);
    await response.text();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    const expired = await fetch(origin + "/_next/static/immutable/chunks/old.js", {
      headers: { cookie: "auth=yes" },
    });
    expect(expired.status).toBe(404);
    expect(facts().invocations).toBe(1);
  });
  it("preserves old middleware denial even with forged dispatch headers", async () => {
    const { origin, facts } = await fixture();
    const response = await fetch(origin + "/_next/static/immutable/chunks/old.js", {
      headers: {
        "x-mw-evaluated": "skip-nomatch",
        "x-output-id": "/",
        "x-internal-secret": "forged",
        "x-dispatch-proof": "forged",
      },
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("denied");
    expect(facts().invocations).toBe(0);
    expect(facts().headers["x-mw-evaluated"]).toBeUndefined();
    expect(facts().headers["x-internal-secret"]).toBeUndefined();
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("streams the action body once and preserves separate cookies", async () => {
    const { origin, facts } = await fixture();
    const response = await fetch(origin + "/form", {
      method: "POST",
      headers: { "next-action": action, cookie: "auth=yes" },
      body: "one mutation",
    });
    expect(await response.text()).toBe("old:one mutation");
    expect(facts().invocations).toBe(1);
    expect(response.headers.getSetCookie()).toEqual(["first=1", "second=2"]);
  });
  it("does not replay a mutation after a reset", async () => {
    const { origin, facts } = await fixture("valid", true);
    const response = await fetch(origin + "/form", {
      method: "POST",
      headers: { "next-action": action, cookie: "auth=yes" },
      body: "one mutation",
    });
    expect(response.status).toBe(502);
    expect(facts().invocations).toBe(1);
  });
  it.each(["expired", "tampered"] as const)(
    "does not forward through an %s index",
    async (mode) => {
      const { origin, facts } = await fixture(mode);
      const response = await fetch(origin + "/_next/static/immutable/chunks/old.js", {
        headers: { cookie: "auth=yes" },
      });
      expect(response.status).toBe(404);
      expect(facts().invocations).toBe(0);
    },
  );
  it("does not pin ordinary navigation to an old deployment ID", async () => {
    const { origin, facts } = await fixture();
    const response = await fetch(origin + "/page", {
      headers: { "x-deployment-id": "old", cookie: "auth=yes" },
    });
    expect(response.status).toBe(404);
    expect(facts().invocations).toBe(0);
  });

  it("answers 504 on timeout and strips cache-tag / x-next-cache-tags from retained responses", async () => {
    const slow = await listen(
      createServer(() => {
        // Never reply so timeout fires.
      }),
    );
    const tagged = await listen(
      createServer((_req, res) => {
        res.writeHead(200, {
          "cache-control": "public, max-age=3600",
          "cache-tag": "deploy-old",
          "x-next-cache-tags": "_N_T_/page",
        });
        res.end("ok");
      }),
    );
    const proxy = await listen(
      createServer(async (req, res) => {
        if (req.url === "/slow") {
          await proxyRetainedBuild(req, res, slow, 40);
        } else {
          await proxyRetainedBuild(req, res, tagged, 1000);
        }
      }),
    );

    const timedOutRes = await fetch(proxy + "/slow");
    expect(timedOutRes.status).toBe(504);
    expect(timedOutRes.headers.get("cache-control")).toBe("no-store");

    const okRes = await fetch(proxy + "/tagged");
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(okRes.headers.get("cache-tag")).toBeNull();
    expect(okRes.headers.get("x-next-cache-tags")).toBeNull();
  });

  it("strips CDN-precedence cache and validator headers from retained responses", async () => {
    const cachedOrigin = await listen(
      createServer((_req, res) => {
        res.writeHead(200, {
          "Cache-Control": "public, max-age=3600",
          "CDN-Cache-Control": "public, max-age=86400",
          "Cloudflare-CDN-Cache-Control": "max-age=86400",
          "Surrogate-Control": "max-age=86400",
          "Edge-Control": "cache-maxage=1d",
          "Vercel-CDN-Cache-Control": "max-age=86400",
          Expires: "Wed, 21 Oct 2035 07:28:00 GMT",
          Age: "120",
          ETag: '"old-build-etag"',
          "Last-Modified": "Wed, 21 Oct 2025 07:28:00 GMT",
          "Cache-Tag": "deploy-old",
          "X-Next-Cache-Tags": "_N_T_/page",
          "Content-Type": "text/plain",
        });
        res.end("retained-body");
      }),
    );
    const proxy = await listen(
      createServer(async (req, res) => {
        await proxyRetainedBuild(req, res, cachedOrigin, 1000);
      }),
    );

    const res = await fetch(proxy + "/cached");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("retained-body");
    expect(res.headers.get("cache-control")).toBe("no-store");
    for (const forbidden of [
      "cdn-cache-control",
      "cloudflare-cdn-cache-control",
      "surrogate-control",
      "edge-control",
      "vercel-cdn-cache-control",
      "expires",
      "age",
      "etag",
      "last-modified",
      "cache-tag",
      "x-next-cache-tags",
    ]) {
      expect(res.headers.get(forbidden), forbidden).toBeNull();
    }
    expect(res.headers.get("content-type")).toBe("text/plain");
  });

  it("prevents Connection header nomination from stripping protected end-to-end, forwarding, and action headers", async () => {
    let seenHeaders: IncomingHttpHeaders = {};
    const retainedOrigin = await listen(
      createServer((req, res) => {
        seenHeaders = req.headers;
        req.resume();
        req.on("end", () => {
          res.writeHead(200, {
            connection: "set-cookie, content-type, x-upstream-hop",
            "set-cookie": "session=kept; HttpOnly",
            "content-type": "text/plain",
            "x-upstream-hop": "should-strip",
          });
          res.end("ok");
        });
      }),
    );
    const proxy = await listen(
      createServer(async (req, res) => {
        await proxyRetainedBuild(req, res, retainedOrigin, 1000);
      }),
    );
    const proxyUrl = new URL(proxy);

    const { status, headers, body } = await new Promise<{
      status: number;
      headers: IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      const payload = "action-payload";
      const req = httpRequest(
        {
          hostname: proxyUrl.hostname,
          port: Number(proxyUrl.port),
          path: "/form",
          method: "POST",
          headers: {
            host: "app.example.com",
            origin: "https://app.example.com",
            cookie: "auth=yes",
            authorization: "Bearer secret-token",
            "x-forwarded-proto": "https",
            "x-forwarded-host": "app.example.com",
            "x-forwarded-for": "203.0.113.10",
            forwarded: "for=203.0.113.10;proto=https",
            "next-action": action,
            "x-deployment-id": "old",
            "content-type": "text/plain",
            "content-length": String(Buffer.byteLength(payload)),
            "x-custom-hop": "should-be-stripped",
            connection:
              "host, origin, cookie, authorization, x-forwarded-proto, x-forwarded-host, " +
              "x-forwarded-for, forwarded, next-action, x-deployment-id, content-type, " +
              "content-length, x-custom-hop",
          },
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }),
          );
        },
      );
      req.on("error", reject);
      req.end(payload);
    });

    expect(status).toBe(200);
    expect(body).toBe("ok");
    expect(seenHeaders.host).toBe("app.example.com");
    expect(seenHeaders.origin).toBe("https://app.example.com");
    expect(seenHeaders.cookie).toBe("auth=yes");
    expect(seenHeaders.authorization).toBe("Bearer secret-token");
    expect(seenHeaders["x-forwarded-proto"]).toBe("https");
    expect(seenHeaders["x-forwarded-host"]).toBe("app.example.com");
    expect(seenHeaders["x-forwarded-for"]).toBe("203.0.113.10");
    expect(seenHeaders.forwarded).toBe("for=203.0.113.10;proto=https");
    expect(seenHeaders["next-action"]).toBe(action);
    expect(seenHeaders["x-deployment-id"]).toBe("old");
    expect(seenHeaders["content-type"]).toBe("text/plain");
    expect(seenHeaders["content-length"]).toBe("14");
    expect(seenHeaders["x-custom-hop"]).toBeUndefined();

    // Upstream Connection nomination must not strip protected response headers either.
    expect(headers["set-cookie"]).toEqual(["session=kept; HttpOnly"]);
    expect(headers["content-type"]).toBe("text/plain");
    expect(headers["x-upstream-hop"]).toBeUndefined();
    expect(headers["cache-control"]).toBe("no-store");
  });

  it("discards previously cached state when a subsequent refresh fails, is malformed, or is tampered", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "retention-evict-"));
    dirs.push(root);
    const file = path.join(root, "index.json");
    let now = 1_750_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const common = {
      defaultPool: "default",
      pools: ["default"],
      gracePeriodSeconds: 300,
      assets: [],
      actions: [],
      origin: "http://127.0.0.1:3000",
      expiresAt: now + 60_000,
    };
    const builds: RetainedBuild[] = [
      { ...common, buildId: "new", deploymentId: "new" },
      {
        ...common,
        buildId: "old",
        deploymentId: "old",
        assets: ["/_next/static/immutable/chunks/old.js"],
        actions: [action],
      },
    ];
    await writeFile(file, JSON.stringify({ new: signRetention(builds, "test-secret") }));
    const reader = createRetentionReader({ file, secret: "test-secret", buildId: "new" });
    const assetUrl = new URL("http://local/_next/static/immutable/chunks/old.js");

    expect((await reader(assetUrl, "GET"))?.buildId).toBe("old");

    // Corrupt the file and advance past the 250ms cache TTL: stale cache MUST be evicted.
    await writeFile(file, "{corrupt");
    now += 300;
    expect(await reader(assetUrl, "GET")).toBeUndefined();

    // Restore valid state, verify recovery, then unlink the file and verify eviction.
    await writeFile(file, JSON.stringify({ new: signRetention(builds, "test-secret") }));
    now += 300;
    expect((await reader(assetUrl, "GET"))?.buildId).toBe("old");

    await rm(file);
    now += 300;
    expect(await reader(assetUrl, "GET")).toBeUndefined();
  });

  it("handles early client disconnect during proxyRetainedBuild cleanly without throwing", async () => {
    let upstreamAborted = false;
    const slowOrigin = await listen(
      createServer((req) => {
        req.on("close", () => {
          upstreamAborted = true;
        });
      }),
    );
    let settled = false;
    let proxyError: unknown;
    const proxy = await listen(
      createServer(async (req, res) => {
        try {
          await proxyRetainedBuild(req, res, slowOrigin, 5000);
          settled = true;
        } catch (err) {
          proxyError = err;
        }
      }),
    );
    const proxyUrl = new URL(proxy);
    const req = httpRequest({
      hostname: proxyUrl.hostname,
      port: Number(proxyUrl.port),
      path: "/_next/static/immutable/chunks/old.js",
      method: "GET",
    });
    req.on("error", () => {});
    req.end();
    await new Promise((r) => setTimeout(r, 30));
    req.destroy();
    await new Promise((r) => setTimeout(r, 50));

    expect(proxyError).toBeUndefined();
    expect(settled).toBe(true);
    expect(upstreamAborted).toBe(true);
  });
});
