import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { fc, it } from "@fast-check/vitest";
import { describe, expect, vi } from "vitest";
import { parseCompositionPlan } from "../../src/composition-plan/parse.js";
import {
  applyMiddlewareRequestHeaders,
  installResolvedResponseHeaders,
} from "../../src/pool-server/dispatch.js";
import { handleWebSocketUpgrade } from "../../src/pool-server/websocket-upgrade.js";
import {
  INTERNAL_DISPATCH_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_SECRET_HEADER,
  PRERENDER_REVALIDATE_REQUEST_HEADERS,
} from "../../src/routing-common.js";
import {
  compileTarget,
  defineTarget,
  kubernetesCluster,
  manualExposure,
} from "../../src/target/index.js";

const execCaptureMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/cli/exec.js", () => ({
  EXEC_TIMEOUTS: { kubectl: 30_000 },
  execCapture: execCaptureMock,
}));

import { readTrustedRoutingRevision } from "../../src/cutover/routing-history.js";

function captureSocket() {
  const socket = new PassThrough();
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  return {
    socket,
    text: () => Buffer.concat(chunks).toString("latin1"),
  };
}

function makeWsDeps() {
  const upgradeHandler = vi.fn(
    async (_ctx: unknown, { node: { socket } }: { node: { socket: PassThrough } }) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
      return { upgraded: true };
    },
  );
  return {
    deps: {
      poolName: "ssr",
      releaseName: "demo",
      buildId: "b1",
      webSocketRegistryScope: {},
      resolve: async () => ({
        kind: "route" as const,
        pool: "ssr",
        matchedPathname: "/ws",
        routeMatches: {},
        resolvedHeaders: undefined,
      }),
      handlerLoader: {
        has: () => true,
        get: () => ({ runtime: "nodejs", type: "APP_ROUTE" }),
        loadUpgrade: async () => upgradeHandler,
      } as any,
    },
    upgradeHandler,
  };
}

describe("WebSocket upgrade authority & origin properties", () => {
  it.prop([
    fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9-]{0,10}\.[a-zA-Z]{2,6}$/),
    fc.constantFrom<"http" | "https">("http", "https"),
    fc.boolean(),
    fc.boolean(),
  ])(
    "accepts RFC 9110 Host headers with uppercase letters and explicit default ports against matching canonical Origin",
    async (host, scheme, includeDefaultPort, sendMatchingOrigin) => {
      const portSuffix = includeDefaultPort ? (scheme === "https" ? ":443" : ":80") : "";
      const hostHeader = `${host}${portSuffix}`;
      const canonicalOrigin = `${scheme}://${host.toLowerCase()}`;
      const headers: Record<string, string> = {
        host: hostHeader,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        ...(scheme === "https" ? { "x-forwarded-proto": "https" } : {}),
        ...(sendMatchingOrigin ? { origin: canonicalOrigin } : {}),
      };
      const req = {
        method: "GET",
        httpVersion: "1.1",
        url: "/ws",
        headers,
        rawHeaders: Object.entries(headers).flatMap(([k, v]) => [k, v]),
      } as unknown as IncomingMessage;
      const { socket, text } = captureSocket();
      const { deps, upgradeHandler } = makeWsDeps();

      const disposition = await handleWebSocketUpgrade(deps, req, socket, Buffer.alloc(0));
      expect(disposition, `response was: ${text()}`).toBe("accepted-local");
      expect(upgradeHandler).toHaveBeenCalledTimes(1);
    },
  );

  it.prop([
    fc.stringMatching(/^[a-z][a-z0-9-]{0,8}\.example\.com$/),
    fc.constantFrom("user@host.com", "host.com/path", "host.com?q=1", "host.com#frag", "host .com"),
  ])(
    "rejects malformed Host headers with 400 before reaching route resolution",
    async (_ok, badHost) => {
      const headers: Record<string, string> = {
        host: badHost,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      };
      const req = {
        method: "GET",
        httpVersion: "1.1",
        url: "/ws",
        headers,
        rawHeaders: Object.entries(headers).flatMap(([k, v]) => [k, v]),
      } as unknown as IncomingMessage;
      const { socket, text } = captureSocket();
      const { deps, upgradeHandler } = makeWsDeps();

      const disposition = await handleWebSocketUpgrade(deps, req, socket, Buffer.alloc(0));
      expect(disposition).toBe("rejected");
      expect(text()).toContain("400");
      expect(upgradeHandler).not.toHaveBeenCalled();
    },
  );
});

describe("dispatch header merging properties", () => {
  it.prop([
    fc.uniqueArray(fc.constantFrom("Set-Cookie", "set-cookie", "SET-COOKIE", "Set-cookie"), {
      minLength: 2,
      maxLength: 3,
    }),
    fc.stringMatching(/^[a-z]{1,6}=[a-z0-9]{1,6}$/),
  ])(
    "installResolvedResponseHeaders preserves all case-variant Set-Cookie keys from handler objects without leaving duplicates",
    (caseVariants, resolvedCookie) => {
      let capturedHeaders: unknown;
      const fakeRes = {
        writeHead(_status: number, headersArg?: unknown) {
          capturedHeaders = headersArg;
          return fakeRes;
        },
        getHeaders: () => ({}),
      } as unknown as ServerResponse;

      const resolved = new Headers();
      resolved.append("set-cookie", resolvedCookie);
      installResolvedResponseHeaders(fakeRes, resolved);

      const handlerObj: Record<string, string | string[]> = {};
      caseVariants.forEach((key, idx) => {
        handlerObj[key] = `h${idx}=v${idx}`;
      });
      fakeRes.writeHead(200, handlerObj);

      const out = capturedHeaders as Record<string, string | string[]>;
      const setCookieKeys = Object.keys(out).filter((k) => k.toLowerCase() === "set-cookie");
      expect(setCookieKeys).toEqual(["set-cookie"]);
      const cookies = Array.isArray(out["set-cookie"]) ? out["set-cookie"] : [out["set-cookie"]];
      for (let idx = 0; idx < caseVariants.length; idx++) {
        expect(cookies).toContain(`h${idx}=v${idx}`);
      }
      expect(cookies).toContain(resolvedCookie);
    },
  );

  it.prop([
    fc.constantFrom(
      INTERNAL_SECRET_HEADER,
      INTERNAL_DISPATCH_PROOF_HEADER,
      ...INTERNAL_DISPATCH_HEADERS,
      ...PRERENDER_REVALIDATE_REQUEST_HEADERS,
      "x-middleware-next",
      "x-nextjs-data",
    ),
    fc.stringMatching(/^[a-z0-9-]{1,12}$/),
  ])(
    "installResolvedResponseHeaders strips internal and revalidate headers on 426 generated WebSocket fallback",
    (forbiddenHeader, safeValue) => {
      let capturedHeaders: unknown;
      const fakeRes = {
        writeHead(_status: number, headersArg?: unknown) {
          capturedHeaders = headersArg;
          return fakeRes;
        },
        getHeaders: () => ({}),
      } as unknown as ServerResponse;

      const resolved = new Headers();
      resolved.set(forbiddenHeader, "secret-value");
      resolved.set("x-safe-header", safeValue);
      installResolvedResponseHeaders(fakeRes, resolved);

      fakeRes.writeHead(426, {
        connection: "close",
        upgrade: "websocket",
        "sec-websocket-version": "13",
      });

      const pairs = capturedHeaders as Array<[string, string]>;
      const lowerNames = pairs.map(([n]) => n.toLowerCase());
      expect(lowerNames).not.toContain(forbiddenHeader.toLowerCase());
      expect(lowerNames).toContain("x-safe-header");
    },
  );

  it.prop([
    fc.constantFrom("__proto__", "constructor", "x-custom-a", "x-custom-b"),
    fc.stringMatching(/^[a-z0-9]{1,12}$/),
    fc.boolean(),
  ])(
    "applyMiddlewareRequestHeaders preserves own headers including __proto__ and strips x-middleware-*",
    (headerName, value, preserveCookie) => {
      const req = {
        headers: { host: "example.com" },
      } as unknown as IncomingMessage;
      const mwHeaders = new Headers();
      mwHeaders.set(headerName, value);
      mwHeaders.set("x-middleware-internal", "should-drop");
      mwHeaders.set("x-middleware-set-cookie", "sid=123; Path=/; HttpOnly");

      applyMiddlewareRequestHeaders(req, mwHeaders, {
        preserveMiddlewareCookieHeader: preserveCookie,
      });

      expect(Object.hasOwn(req.headers, headerName)).toBe(true);
      expect(req.headers[headerName]).toBe(value);
      expect(Object.hasOwn(req.headers, "x-middleware-internal")).toBe(false);
      expect(req.headers.host).toBe("example.com");
      if (preserveCookie) {
        expect(req.headers["x-middleware-set-cookie"]).toBe("sid=123; Path=/; HttpOnly");
      } else {
        expect(req.headers.cookie).toBe("sid=123");
      }
    },
  );
});

describe("readTrustedRoutingRevision image parsing properties", () => {
  it.prop([
    fc.integer({ min: 1024, max: 65535 }),
    fc.stringMatching(/^[a-z0-9]{4,12}$/),
    fc.constantFrom<"untagged" | "tagged" | "digested">("untagged", "tagged", "digested"),
  ])(
    "resolves buildId accurately for ported registries without confusing :port for an image tag",
    async (port, targetBuildId, refKind) => {
      const digest = `sha256:${"a".repeat(64)}`;
      const image =
        refKind === "untagged"
          ? `localhost:${port}/app/routing-service`
          : refKind === "tagged"
            ? `localhost:${port}/app/routing-service:${targetBuildId}`
            : `localhost:${port}/app/routing-service@${digest}`;

      execCaptureMock.mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          items: [
            {
              metadata: {
                ownerReferences: [
                  {
                    apiVersion: "apps/v1",
                    kind: "Deployment",
                    name: "demo-routing-service",
                    uid: "uid-1",
                    controller: true,
                  },
                ],
              },
              spec: {
                template: {
                  spec: {
                    containers: [
                      {
                        name: "routing-service",
                        image,
                        env: [{ name: "NEXT_BUILD_ID", value: targetBuildId }],
                      },
                    ],
                  },
                },
              },
            },
          ],
        }),
        stderr: "",
      });

      const rev = await readTrustedRoutingRevision({
        releaseName: "demo",
        deploymentName: "demo-routing-service",
        deploymentUid: "uid-1",
        namespace: "default",
        targetBuildId,
        live: {
          image: `localhost:${port}/app/routing-service:other`,
          imageTag: "other",
          internalSecretRef: null,
          nodeArchitecture: null,
        },
      });
      expect(rev.image).toBe(image);
    },
  );
});

describe("parseCompositionPlan fuzzing properties", () => {
  function basePlan() {
    const target = defineTarget({
      cluster: kubernetesCluster(),
      exposure: manualExposure({
        hosts: [{ hostname: "app.example.com", tls: { enabled: false } }],
      }),
    });
    return compileTarget(target, {
      releaseName: "demo",
      namespace: "app-ns",
      buildId: "b1",
      imageRegistry: "registry.example.com/app",
      defaultPool: "ssr",
      pools: ["ssr"],
      failurePolicy: "closed",
    }).plan;
  }

  it.prop([
    fc.constantFrom("__proto__", "constructor", "prototype"),
    fc.constantFrom("Secret", "ConfigMapList", "ServiceList", "List"),
  ])(
    "rejects plans with forbidden prototype keys or forbidden manifest kinds",
    (badKey, badKind) => {
      const valid = basePlan();
      // Valid plan round-trips through JSON.
      expect(() => parseCompositionPlan(JSON.parse(JSON.stringify(valid)))).not.toThrow();

      // Injecting forbidden prototype key via JSON.parse into a manifest body must throw.
      const withBadKey = JSON.parse(JSON.stringify(valid)) as any;
      withBadKey.operations.resources.objects = [
        JSON.parse(
          `{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"cm1","namespace":"app-ns"},"data":{"${badKey}":"v"}}`,
        ),
      ];
      expect(() => parseCompositionPlan(withBadKey)).toThrow();

      // Forbidden manifest kind (Secret / *List / List) must throw.
      const withBadKind = JSON.parse(JSON.stringify(valid)) as any;
      withBadKind.operations.resources.objects = [
        {
          apiVersion: "v1",
          kind: badKind,
          metadata: { name: "obj1", namespace: "app-ns" },
        },
      ];
      expect(() => parseCompositionPlan(withBadKind)).toThrow();

      // Cross-namespace object must throw.
      const withCrossNs = JSON.parse(JSON.stringify(valid)) as any;
      withCrossNs.operations.resources.objects = [
        {
          apiVersion: "v1",
          kind: "ConfigMap",
          metadata: { name: "cm1", namespace: "other-ns" },
        },
      ];
      expect(() => parseCompositionPlan(withCrossNs)).toThrow();
    },
  );
});
