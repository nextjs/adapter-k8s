import {
  createServer,
  createSecureServer,
  type Http2Server,
  type ServerHttp2Session,
} from "node:http2";
import type { Socket } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { create } from "@bufbuild/protobuf";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import type { ConnectRouter } from "@connectrpc/connect";
import {
  ExternalProcessor,
  ProcessingResponseSchema,
  CommonResponse_ResponseStatus,
  type ProcessingRequest,
  type ProcessingResponse,
} from "./protos/envoy/service/ext_proc/v3/external_processor_pb.js";
import { HeaderValueOption_HeaderAppendAction } from "./protos/envoy/config/core/v3/base_pb.js";
import type { StatusCode } from "./protos/envoy/type/v3/http_status_pb.js";
import type {
  HeaderValue,
  HeaderValueOption as PlainHeaderValueOption,
  ProcessingResponse as PlainProcessingResponse,
} from "./ext-proc-types.js";
import { buildHeaderMutationResponse } from "./response-builders.js";
import { releaseRoutingResponse } from "./handler.js";
import {
  INTERNAL_DISPATCH_HEADERS,
  INTERNAL_DISPATCH_PROOF_HEADER,
  INTERNAL_SECRET_HEADER,
  UNTRUSTED_NEXT_REQUEST_HEADERS,
} from "../routing-common.js";
import {
  injectTraceHeaders,
  metricHttpMethod,
  recordRoutingRequest,
  recordSpanError,
  requestParentContext,
  runtimeTelemetryAttributes,
  setSpanAttributes,
  setSpanHttpStatus,
  withAdapterSpan,
  type TraceHeaderCarrier,
} from "../telemetry.js";

export interface RoutingServerOptions {
  handler: (requestHeaders: HeaderValue[]) => Promise<PlainProcessingResponse>;
  port: number;
  /** Explicit bind host. Production defaults to every pod interface. */
  host?: string | undefined;
  // When a handler throws, fail-open (CONTINUE, let the request through) if true,
  // else fail-closed with an immediate 500. Defaults to true to preserve the
  // historical behavior. See ROUTING_FAIL_OPEN wiring in index.ts.
  failOpen?: boolean;
  // Per-request budget (ms) for the handler; 0 disables. Shed a slow request
  // deterministically before the ext_proc deadline. Only bounds async slowness.
  timeoutMs?: number;
  /** Idle HTTP/2 session timeout (ms); closes only when zero streams are active. 0 disables. */
  idleTimeoutMs?: number;
}

const EXT_PROC_READ_MAX_BYTES = 1024 * 1024; // 1 MiB per inbound ext_proc message
const EXT_PROC_WRITE_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB per outbound ext_proc message
const HTTP2_MAX_CONCURRENT_STREAMS = 1024;
const HTTP2_MAX_SESSION_MEMORY_MB = 16;
const DEFAULT_HTTP2_SESSION_IDLE_TIMEOUT_MS = 120_000;

const encoder = new TextEncoder();
// N40: a body that is ALREADY bytes must pass through untouched. Encoding a string is only
// correct for the text responses this tier authors itself; re-encoding a middleware-authored
// binary body mangled every byte >= 0x80 into U+FFFD (3 bytes each).
const toBytes = (s: string | Uint8Array): Uint8Array =>
  typeof s === "string" ? encoder.encode(s) : s;

// --- Boundary converters -------------------------------------------------
// The handler (fixes A-D) works with the plain internal ext-proc-types shape.
// Envoy/GCP speak protobuf, so we translate at the transport edge only, using
// the generated protobuf-es messages (real envoy.service.ext_proc.v3 types).

// Extracts the request-header list from an incoming ProcessingRequest, or null
// for any other callout kind (we only act on request_headers, as before).
// Envoy usually delivers header values in `raw_value` (bytes), leaving `value`
// empty — the handler already reads both, so both are carried across.
function requestHeadersToPlain(req: ProcessingRequest): HeaderValue[] | null {
  if (req.request.case !== "requestHeaders") return null;
  const headers = req.request.value.headers?.headers ?? [];
  return headers.map((h) => {
    const out: HeaderValue = { key: h.key };
    if (h.value) out.value = h.value;
    if (h.rawValue.length) out.rawValue = Buffer.from(h.rawValue);
    return out;
  });
}

function requestMetricHttpMethod(headers: HeaderValue[]): string {
  const raw = headers.find((header) => header.key.toLowerCase() === ":method");
  return metricHttpMethod(raw?.value ?? raw?.rawValue?.toString("utf-8"));
}

function requestTraceCarrier(headers: HeaderValue[]): TraceHeaderCarrier {
  const carrier: TraceHeaderCarrier = {};
  for (const header of headers) {
    const key = header.key.toLowerCase();
    if (key.startsWith(":")) continue;
    const value = header.value ?? header.rawValue?.toString("utf-8");
    if (value !== undefined) carrier[key] = value;
  }
  return carrier;
}

function plainResponseHeader(response: PlainProcessingResponse, name: string): string | undefined {
  return response.requestHeaders?.response?.headerMutation?.setHeaders?.find(
    (entry) => entry.header.key.toLowerCase() === name,
  )?.header.value;
}

function setPlainRequestHeader(
  response: PlainProcessingResponse,
  key: "traceparent" | "tracestate",
  value: string,
): void {
  const common = response.requestHeaders?.response;
  if (!common) return; // immediate responses never reach a pool
  common.headerMutation ??= {};
  common.headerMutation.setHeaders ??= [];
  const existing = common.headerMutation.setHeaders.find(
    (entry) => entry.header.key.toLowerCase() === key,
  );
  if (existing) {
    existing.header.value = value;
    delete existing.header.rawValue;
    existing.appendAction = "OVERWRITE_IF_EXISTS_OR_ADD";
    return;
  }
  common.headerMutation.setHeaders.push({
    header: { key, value },
    appendAction: "OVERWRITE_IF_EXISTS_OR_ADD",
  });
}

function routingResult(response: PlainProcessingResponse): {
  result: "routed" | "continued" | "immediate_response";
  pool?: string;
  statusCode?: number;
} {
  if (response.immediateResponse) {
    return {
      result: "immediate_response",
      ...(response.immediateResponse.status?.code !== undefined
        ? { statusCode: response.immediateResponse.status.code }
        : {}),
    };
  }
  const pool = plainResponseHeader(response, "x-upstream-pool");
  return { result: pool ? "routed" : "continued", ...(pool ? { pool } : {}) };
}

function mapAppendAction(
  action: PlainHeaderValueOption["appendAction"],
): HeaderValueOption_HeaderAppendAction {
  return action === "APPEND_IF_EXISTS_OR_ADD"
    ? HeaderValueOption_HeaderAppendAction.APPEND_IF_EXISTS_OR_ADD
    : HeaderValueOption_HeaderAppendAction.OVERWRITE_IF_EXISTS_OR_ADD;
}

// Header values are emitted as raw_value (bytes) to match how Envoy/GCP expect
// mutated headers (mirrors the App Hosting adapter POC, where `value` is empty).
function toProtoSetHeaders(entries: PlainHeaderValueOption[]) {
  return entries.map((e) => ({
    header: { key: e.header.key, rawValue: toBytes(e.header.value ?? "") },
    appendAction: mapAppendAction(e.appendAction),
  }));
}

// Converts the handler's plain ProcessingResponse into the generated protobuf
// message that goes on the wire.
export function plainResponseToProto(plain: PlainProcessingResponse): ProcessingResponse {
  if (plain.immediateResponse) {
    const ir = plain.immediateResponse;
    return create(ProcessingResponseSchema, {
      response: {
        case: "immediateResponse",
        value: {
          status: { code: (ir.status?.code ?? 200) as StatusCode },
          headers: { setHeaders: toProtoSetHeaders(ir.headers?.setHeaders ?? []) },
          body: ir.body != null ? toBytes(ir.body) : new Uint8Array(),
        },
      },
    });
  }

  const common = plain.requestHeaders?.response;
  return create(ProcessingResponseSchema, {
    response: {
      case: "requestHeaders",
      value: {
        response: {
          status:
            common?.status === "CONTINUE_AND_REPLACE"
              ? CommonResponse_ResponseStatus.CONTINUE_AND_REPLACE
              : CommonResponse_ResponseStatus.CONTINUE,
          headerMutation: {
            setHeaders: toProtoSetHeaders(common?.headerMutation?.setHeaders ?? []),
            removeHeaders: common?.headerMutation?.removeHeaders ?? [],
          },
          clearRouteCache: common?.clearRouteCache ?? false,
        },
      },
    },
  });
}

// Answer an unexpected (non-request_headers) callout phase with the response case
// that MATCHES the request's phase, with a default-CONTINUE verdict. A fully-empty
// ProcessingResponse (no oneof set) may itself be treated as a protocol error by
// Envoy — the spec expects requestBody → BodyResponse, responseHeaders →
// HeadersResponse, *Trailers → TrailersResponse. This keeps the existing
// don't-stall behavior (exactly one response per request message) while speaking
// the phase Envoy asked about.
function phaseEchoResponse(req: ProcessingRequest): ProcessingResponse {
  const commonContinue = { response: { status: CommonResponse_ResponseStatus.CONTINUE } };
  switch (req.request.case) {
    case "responseHeaders":
      return create(ProcessingResponseSchema, {
        response: { case: "responseHeaders", value: commonContinue },
      });
    case "requestBody":
      return create(ProcessingResponseSchema, {
        response: { case: "requestBody", value: commonContinue },
      });
    case "responseBody":
      return create(ProcessingResponseSchema, {
        response: { case: "responseBody", value: commonContinue },
      });
    case "requestTrailers":
      return create(ProcessingResponseSchema, {
        response: { case: "requestTrailers", value: {} },
      });
    case "responseTrailers":
      return create(ProcessingResponseSchema, {
        response: { case: "responseTrailers", value: {} },
      });
    default:
      // Unknown/unset phase — nothing to echo; an empty response is the best we can do.
      return create(ProcessingResponseSchema, {});
  }
}

function internalError500(): ProcessingResponse {
  return create(ProcessingResponseSchema, {
    response: {
      case: "immediateResponse",
      value: {
        status: { code: 500 as StatusCode },
        body: toBytes("Internal routing error"),
      },
    },
  });
}

// Reject a handler promise after `ms` so a slow request is shed deterministically
// *before* the ext_proc deadline, instead of piling up. NOTE: this only bounds
// ASYNC slowness (e.g. middleware awaiting a slow upstream) — a synchronously
// CPU-blocking middleware stalls the single event loop and the timer can't fire;
// isolating that needs worker threads (future work).
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (!ms || ms <= 0) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`routing handler timeout after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// Builds the bidi-streaming Process handler. Exported for unit testing without
// standing up a server.
export function createProcessHandler(
  handler: RoutingServerOptions["handler"],
  failOpen: boolean,
  timeoutMs = 0,
) {
  return async function* process(
    requests: AsyncIterable<ProcessingRequest>,
  ): AsyncGenerator<ProcessingResponse> {
    for await (const req of requests) {
      const requestHeaders = requestHeadersToPlain(req);
      if (!requestHeaders) {
        // Unexpected phase (we negotiate REQUEST_HEADERS only, but a config skew
        // could deliver body/response phases): ext_proc requires one response per
        // request message — answer with the phase-matching CONTINUE response
        // instead of going silent and stalling the stream.
        yield phaseEchoResponse(req);
        continue;
      }
      const startedAt = performance.now();
      const method = requestMetricHttpMethod(requestHeaders);
      const providerAttributes = runtimeTelemetryAttributes();
      const parentContext = requestParentContext(requestTraceCarrier(requestHeaders), false);
      let plainResult: PlainProcessingResponse | undefined;
      try {
        const response = await withAdapterSpan(
          "adapter-k8s.routing.request",
          parentContext,
          {
            "adapter_k8s.component": "routing-service",
            "http.request.method": method,
            ...providerAttributes,
          },
          async ({ span, spanContext }) => {
            let metricAttributes = {
              "adapter_k8s.component": "routing-service",
              "http.request.method": method,
              "adapter_k8s.routing.result": failOpen ? "fail_open" : "fail_closed",
              ...providerAttributes,
            };
            try {
              const result = await withTimeout(handler(requestHeaders), timeoutMs);
              plainResult = result;
              const outcome = routingResult(result);
              metricAttributes = {
                "adapter_k8s.component": "routing-service",
                "http.request.method": method,
                "adapter_k8s.routing.result": outcome.result,
                ...providerAttributes,
                ...(outcome.pool ? { "adapter_k8s.pool.name": outcome.pool } : {}),
              };
              setSpanAttributes(span, metricAttributes);
              if (outcome.statusCode !== undefined) setSpanHttpStatus(span, outcome.statusCode);

              // Propagate the routing span to the pool. The handler's header-budget guard keeps a
              // 2 KiB reserve for post-ext_proc mutations; these bounded W3C fields fit inside it.
              injectTraceHeaders(spanContext, (key, value) =>
                setPlainRequestHeader(result, key, value),
              );
              return plainResponseToProto(result);
            } catch (err) {
              console.error("ext_proc handler error:", err);
              recordSpanError(span, err);
              setSpanAttributes(span, metricAttributes);
              if (!failOpen) setSpanHttpStatus(span, 500);
              if (!failOpen) return internalError500();

              // The request still reaches a pool on fail-open. Strip every spoofable internal
              // dispatch/credential header and clear the route cache so a client-supplied
              // x-upstream-pool or dispatch header cannot survive fail-open, while still
              // propagating this failed routing span so the trace stays connected.
              const continued = buildHeaderMutationResponse(
                [],
                [
                  ...INTERNAL_DISPATCH_HEADERS,
                  ...UNTRUSTED_NEXT_REQUEST_HEADERS,
                  INTERNAL_SECRET_HEADER,
                  INTERNAL_DISPATCH_PROOF_HEADER,
                ],
              );
              injectTraceHeaders(spanContext, (key, value) =>
                setPlainRequestHeader(continued, key, value),
              );
              return plainResponseToProto(continued);
            } finally {
              recordRoutingRequest(performance.now() - startedAt, metricAttributes);
            }
          },
        );
        yield response;
      } finally {
        if (plainResult) releaseRoutingResponse(plainResult);
      }
    }
  };
}

// A lightweight plaintext HTTP health endpoint on a side port. A TCP probe passes
// at the socket layer even when the event loop is wedged; an httpGet probe must be
// *processed* by the loop, so a blocked/broken service fails it and gets evicted —
// which is the failure the ext_proc callout would otherwise hit silently.
export async function startHealthServer(
  port: number,
  isReady: () => boolean,
  host = "0.0.0.0",
  onDrain?: () => void,
): Promise<HealthServer> {
  const srv = createHttpServer((req, res) => {
    if (req.url === "/drain" && req.method === "POST" && onDrain) {
      // Only the in-container preStop hook may withdraw readiness. Never trust
      // forwarded headers: the same port is reachable by external health probes.
      const peer = req.socket.remoteAddress;
      if (peer !== "127.0.0.1" && peer !== "::1" && peer !== "::ffff:127.0.0.1") {
        res.writeHead(403);
        res.end();
        return;
      }
      req.resume();
      onDrain();
      res.writeHead(200);
      res.end("draining");
      return;
    }
    if (req.url === "/healthz" || req.url === "/readyz") {
      const ready = req.url !== "/readyz" || isReady();
      res.writeHead(ready ? 200 : 503, { "content-type": "text/plain" });
      res.end(ready ? "ok" : "not-ready");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, host, resolve);
  });
  const address = srv.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  console.log(`Routing health server on port ${boundPort}`);
  return {
    port: boundPort,
    close: () =>
      new Promise<void>((r) => {
        srv.close(() => r());
        srv.closeAllConnections?.();
      }),
  };
}
interface HealthServer {
  port: number;
  close(): Promise<void>;
}

export function createRoutingServer(options: RoutingServerOptions) {
  const {
    handler,
    port,
    host = "0.0.0.0",
    failOpen = true,
    timeoutMs = 0,
    idleTimeoutMs = DEFAULT_HTTP2_SESSION_IDLE_TIMEOUT_MS,
  } = options;

  const processImpl = createProcessHandler(handler, failOpen, timeoutMs);
  const routes = (router: ConnectRouter) =>
    router.service(ExternalProcessor, { process: processImpl });

  // GCP ext_proc callouts require HTTP/2 over TLS on the data path (the gRPC health
  // check can be plaintext, which is why an h2c server looks HEALTHY but the callout
  // silently fails). Serve TLS when a cert is provided; fall back to plaintext h2c
  // (emulate / local) otherwise. allowHTTP1 stays OFF on the TLS server: the ext_proc
  // data path is HTTP/2-only and health checks run on the separate plaintext HTTP
  // server, so HTTP/1.1 would be pure attack surface (it lets any Connect-protocol
  // client speak to the service trivially).
  const certFile = process.env.TLS_CERT_FILE;
  const keyFile = process.env.TLS_KEY_FILE;
  // S26: an explicit h2c transport is authoritative. Relying only on "do the cert files
  // exist" would flip back to TLS the moment a stale cert was left in the image or an
  // emptyDir survived a restart — and the mismatch is invisible (health stays green while
  // every callout fails).
  const h2cDeclared = process.env.ROUTING_TRANSPORT?.trim() === "h2c";
  const useTls =
    !h2cDeclared && !!(certFile && keyFile && existsSync(certFile) && existsSync(keyFile));
  const nodeHandler = connectNodeAdapter({
    routes,
    readMaxBytes: EXT_PROC_READ_MAX_BYTES,
    writeMaxBytes: EXT_PROC_WRITE_MAX_BYTES,
  });
  const h2Limits = {
    settings: { maxConcurrentStreams: HTTP2_MAX_CONCURRENT_STREAMS },
    maxSessionMemory: HTTP2_MAX_SESSION_MEMORY_MB,
  };
  const server: Http2Server = useTls
    ? createSecureServer(
        {
          ...h2Limits,
          cert: readFileSync(certFile!),
          key: readFileSync(keyFile!),
          allowHTTP1: false,
        },
        nodeHandler,
      )
    : createServer(h2Limits, nodeHandler);
  console.log(`Routing service transport: ${useTls ? "TLS (h2)" : "plaintext (h2c)"}`);

  const sessions = new Set<ServerHttp2Session>();
  const sockets = new Set<Socket>();
  let closing = false;
  let stopped: Promise<void> | undefined;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
    let activeStreams = 0;
    session.on("stream", (stream) => {
      activeStreams++;
      stream.once("close", () => {
        activeStreams = Math.max(0, activeStreams - 1);
      });
    });
    if (idleTimeoutMs > 0) {
      session.setTimeout(idleTimeoutMs, () => {
        // Never sever a session carrying active ext_proc streams; close only when truly idle.
        if (activeStreams === 0 && !session.closed && !session.destroyed) {
          session.close();
        }
      });
    }
    // A TLS handshake accepted before listener closure can finish after it.
    if (closing) session.close();
  });

  return {
    start(): Promise<{ port: number }> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const address = server.address();
          const boundPort = typeof address === "object" && address ? address.port : port;
          console.log(`Routing service listening on port ${boundPort}`);
          resolve({ port: boundPort });
        });
      });
    },

    stop({ delayMs = 0, graceMs = 30_000 } = {}): Promise<void> {
      if (stopped) return stopped;
      for (const [name, value] of Object.entries({ delayMs, graceMs })) {
        if (!Number.isSafeInteger(value) || value < 0 || value > 600_000)
          throw new Error(`Invalid routing shutdown ${name}`);
      }
      stopped = new Promise((resolve, reject) => {
        const close = () => {
          closing = true;
          const deadline = setTimeout(() => {
            console.warn(`Routing drain deadline: closing ${sockets.size} remaining connections`);
            for (const session of sessions) session.destroy();
            // Also bound incomplete TLS/HTTP2 handshakes that never produced a session.
            for (const socket of sockets) socket.destroy();
          }, graceMs);
          server.close((err) => {
            clearTimeout(deadline);
            if (err) reject(err);
            else resolve();
          });
          // Recent Node 24 versions do this inside server.close(); keep the contract
          // explicit for older supported runtimes. Accepted middleware calls finish.
          for (const session of sessions) session.close();
        };
        // Readiness is withdrawn by the lifecycle before calling stop. Keep the
        // listener AND sessions usable while the load balancer removes the endpoint.
        if (delayMs) setTimeout(close, delayMs);
        else close();
      });
      return stopped;
    },

    get server() {
      return server;
    },
  };
}
