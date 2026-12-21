import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAllDocuments, stringify } from "yaml";
import { expect, it } from "vitest";
import { gatewayConfig, prepareDeployment } from "../scripts/k3s/helm.mjs";

function routes(fault = "") {
  return [
    {
      kind: "Gateway",
      metadata: { name: "edge" },
      spec: { listeners: [{ hostname: "e2e.localhost", protocol: "HTTP" }] },
    },
    {
      kind: "HTTPRoute",
      metadata: { name: "web" },
      spec: {
        hostnames: ["e2e.localhost"],
        parentRefs: [{ name: fault === "disconnected route" ? "other" : "edge" }],
        rules: [
          {
            matches: [{ path: { type: "PathPrefix", value: "/" } }],
            backendRefs: [{ name: "app-origin", port: 3000 }],
          },
        ],
      },
    },
    {
      kind: "EnvoyExtensionPolicy",
      spec: {
        targetRefs: [{ kind: "HTTPRoute", name: fault === "wrong target" ? "other" : "web" }],
        extProc: [
          {
            failOpen: fault === "fail open",
            backendRefs: [
              {
                name: "app-routing",
                port: 8443,
                namespace: fault === "foreign backend" ? "other" : undefined,
              },
            ],
          },
        ],
      },
    },
    ...[
      ["app-origin", 3000],
      ["app-routing", 8443],
    ]
      .filter(([name]) => fault !== "missing service" || name !== "app-routing")
      .map(([name, port]) => ({
        kind: "Service",
        metadata: { name },
        spec: { ports: [{ port }] },
      })),
  ];
}

it("uses the rendered route and policy backends with verified TLS for ext_proc", () => {
  const { clusters } = gatewayConfig(routes()).static_resources;
  const [pool, routing] = clusters;
  const socket = "load_assignment.endpoints.0.lb_endpoints.0.endpoint.address.socket_address";
  expect(pool).toHaveProperty(socket, { address: "app-origin", port_value: 3000 });
  expect(routing).toHaveProperty(socket, { address: "app-routing", port_value: 8443 });
  expect(routing.transport_socket.typed_config).toMatchObject({
    sni: "app-routing",
    common_tls_context: {
      alpn_protocols: ["h2"],
      validation_context: {
        trusted_ca: { filename: "/config/ca.crt" },
        match_typed_subject_alt_names: [{ san_type: "DNS", matcher: { exact: "app-routing" } }],
      },
    },
  });
});

it.each(["missing service", "disconnected route", "wrong target", "fail open", "foreign backend"])(
  "rejects %s instead of silently using the pool",
  (kind) => {
    expect(() => gatewayConfig(routes(kind))).toThrow();
  },
);

it("retains the generated pool probes, selector and compression sidecar while staging two replicas", () => {
  const probe = { httpGet: { path: "/readyz", port: 3000 } };
  const container = { name: "pool-server", readinessProbe: probe, env: [], volumeMounts: [] };
  const spec = {
    selector: { matchLabels: { test: "pool" } },
    template: { spec: { containers: [container, { name: "compression" }], volumes: [] } },
  };
  prepareDeployment({ spec });
  expect(spec).toMatchObject({
    replicas: 2,
    selector: { matchLabels: { test: "pool" } },
    template: {
      spec: {
        initContainers: [{ name: "stage" }],
        containers: [
          {
            command: ["node", "pool-server.cjs"],
            readinessProbe: probe,
            volumeMounts: [{ subPath: "app", mountPath: "/app" }],
          },
          { name: "compression" },
        ],
      },
    },
  });
});

it("only submits the route resources to the test namespace for API validation", async () => {
  const { validationResources } = await import("../scripts/k3s/helm.mjs");
  const input = routes();
  const result = validationResources(input, "adapter-e2e-abcde");
  expect(result.map((obj: { kind: string }) => obj.kind)).toEqual(["Gateway", "HTTPRoute"]);
  expect(
    result.every(
      (obj: { metadata: { namespace: string } }) => obj.metadata.namespace === "adapter-e2e-abcde",
    ),
  ).toBe(true);
  expect(input[0]?.metadata).not.toHaveProperty("namespace");
});

it("budgets for the staged routing application alongside runtime storage", () => {
  const app = {
    name: "routing-service",
    env: [{ name: "ROUTING_TRANSPORT", value: "h2c" }],
    volumeMounts: [],
    resources: {
      requests: { "ephemeral-storage": "64Mi" },
      limits: { "ephemeral-storage": "128Mi", memory: "512Mi" },
    },
  };
  const pod = { containers: [app], volumes: [] };
  prepareDeployment({ spec: { template: { spec: pod } } });
  expect(pod.volumes).toContainEqual({ name: "app", emptyDir: { sizeLimit: "1Gi" } });
  expect(app.resources).toEqual({
    requests: { "ephemeral-storage": "64Mi" },
    limits: { "ephemeral-storage": "1152Mi", memory: "512Mi" },
  });
});

it("renders the isolated NetworkPolicy with same-namespace, DNS, and public-only TCP 80/443 egress", () => {
  const dir = mkdtempSync(join(tmpdir(), "k3s-helm-policy-"));
  try {
    const caPath = join(dir, "ca.crt");
    writeFileSync(caPath, "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n");
    const input = routes()
      .map((obj) => stringify(obj))
      .join("---\n");
    const rendered = spawnSync(process.execPath, ["scripts/k3s/helm.mjs"], {
      input,
      encoding: "utf8",
      env: {
        ...process.env,
        K3S_TEST_NAMESPACE: "adapter-e2e-abcde",
        K3S_TEST_CA: caPath,
      },
    });
    expect(rendered.status, rendered.stderr).toBe(0);
    const docs = parseAllDocuments(rendered.stdout).map((doc) => doc.toJS());
    const policy = docs.find(
      (doc: { kind?: string; metadata?: { name?: string } }) =>
        doc.kind === "NetworkPolicy" && doc.metadata?.name === "isolated",
    );
    expect(policy).toBeDefined();
    expect(policy.spec.ingress).toEqual([{ from: [{ podSelector: {} }] }]);
    expect(policy.spec.egress).toEqual([
      { to: [{ podSelector: {} }] },
      {
        to: [
          { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } },
        ],
        ports: [
          { protocol: "UDP", port: 53 },
          { protocol: "TCP", port: 53 },
        ],
      },
      {
        to: [
          {
            ipBlock: {
              cidr: "0.0.0.0/0",
              except: [
                "10.0.0.0/8",
                "172.16.0.0/12",
                "192.168.0.0/16",
                "169.254.0.0/16",
                "100.64.0.0/10",
                "127.0.0.0/8",
              ],
            },
          },
        ],
        ports: [
          { protocol: "TCP", port: 443 },
          { protocol: "TCP", port: 80 },
        ],
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
