#!/usr/bin/env node
// Helm post-renderer for a single, namespaced test release. No controller is
// installed. Interpret only the adapter's one-host, one-origin smoke fixture.
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { parse, parseAllDocuments, stringify } from "yaml";

function single(items, description) {
  if (items?.length !== 1) throw new Error("Expected one " + description);
  return items[0];
}

export function gatewayConfig(objects) {
  const spec = (kind) =>
    single(
      objects.filter((o) => o.kind === kind),
      kind,
    );
  const gateway = spec("Gateway");
  const route = spec("HTTPRoute");
  const policy = spec("EnvoyExtensionPolicy").spec;
  const listener = single(gateway.spec.listeners, "listener");
  const parent = single(route.spec.parentRefs, "parent");
  const target = single(policy.targetRefs, "policy target");
  const processor = single(policy.extProc, "processor");
  const rule = single(route.spec.rules, "route rule");
  const path = single(rule.matches, "match").path;
  if (
    parent.namespace ||
    parent.name !== gateway.metadata.name ||
    listener.protocol !== "HTTP" ||
    listener.hostname !== single(route.spec.hostnames, "hostname") ||
    path.type !== "PathPrefix" ||
    path.value !== "/" ||
    target.kind !== "HTTPRoute" ||
    target.name !== route.metadata.name ||
    processor.failOpen !== false
  )
    throw new Error("Unsupported Gateway or ext_proc binding");
  const envoy = parse(
    readFileSync(new URL("../../integration/envoy.yaml", import.meta.url), "utf8"),
  );
  const resources = envoy.static_resources;
  const manager = resources.listeners[0].filter_chains[0].filters[0].typed_config;
  // The generated pool Deployment already runs the compression proxy.
  manager.http_filters = manager.http_filters.filter(
    (f) =>
      !f.name.includes("compressor") &&
      !f.typed_config?.extension_config?.name?.includes("compressor"),
  );
  for (const [name, refs] of [
    ["pool_server", rule.backendRefs],
    ["routing_service", processor.backendRefs],
  ]) {
    const ref = single(refs, "backend");
    const service = single(
      objects.filter((o) => o.kind === "Service" && o.metadata.name === ref.name),
      "Service",
    );
    if (
      ref.namespace ||
      (ref.kind && ref.kind !== "Service") ||
      !service.spec.ports.some((p) => p.port === ref.port)
    )
      throw new Error("Invalid local Service reference");
    const cluster = single(
      resources.clusters.filter((c) => c.name === name),
      "Envoy cluster",
    );
    cluster.type = "STRICT_DNS";
    cluster.dns_lookup_family = "V4_ONLY";
    cluster.load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address = {
      address: ref.name,
      port_value: ref.port,
    };
    if (name === "routing_service")
      cluster.transport_socket = {
        name: "envoy.transport_sockets.tls",
        typed_config: {
          "@type":
            "type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext",
          sni: ref.name,
          common_tls_context: {
            alpn_protocols: ["h2"],
            validation_context: {
              trusted_ca: { filename: "/config/ca.crt" },
              match_typed_subject_alt_names: [{ san_type: "DNS", matcher: { exact: ref.name } }],
            },
          },
        },
      };
  }
  envoy.admin = { address: { socket_address: { address: "127.0.0.1", port_value: 9901 } } };
  return envoy;
}

export function prepareDeployment({ spec }) {
  const pod = spec.template.spec;
  const app = single(
    pod.containers.filter((c) => ["routing-service", "pool-server"].includes(c.name)),
    "Node runtime",
  );
  const routing = app.name === "routing-service";
  spec.replicas = routing ? 1 : 2;
  // The harness removes the whole release together. Skip the production LB drain.
  pod.terminationGracePeriodSeconds = 5;
  for (const container of pod.containers) delete container.lifecycle;
  app.image = "node:24-bookworm-slim";
  app.workingDir = "/app";
  app.command = ["node", app.name + ".cjs"];
  delete app.args;
  pod.volumes.push({ name: "app", emptyDir: { sizeLimit: "1Gi" } });
  // Extract into a directory owned by the runtime UID. The emptyDir root is
  // kubelet-owned, and staging must finish before the startup probe clock starts.
  pod.initContainers = [
    {
      name: "stage",
      image: app.image,
      securityContext: app.securityContext,
      command: ["sh", "-ec", "until test -f /stage/ready; do sleep 1; done; sleep 1"],
      volumeMounts: [{ name: "app", mountPath: "/stage" }],
    },
  ];
  app.volumeMounts.push({ name: "app", mountPath: "/app", subPath: "app" });
  // otel-span-end selects its instrumentation in register(), after the build.
  // Pass only this fixture switch, never the deploy worker’s environment.
  if (
    process.env.ADAPTER_K8S_E2E_RUNTIME_LOGS === "1" &&
    ["0", "1"].includes(process.env.ENABLE_OTEL)
  ) {
    app.env.push({ name: "ENABLE_OTEL", value: process.env.ENABLE_OTEL });
  }
  if (routing) {
    // Production ships the app in a read-only image layer. Here the staged
    // emptyDir counts toward pod usage, so reserve its 1 GiB in addition to
    // the routing container's normal 128 MiB for logs and temporary files.
    app.resources.limits["ephemeral-storage"] = "1152Mi";
    single(
      app.env.filter((e) => e.name === "ROUTING_TRANSPORT"),
      "routing transport",
    ).value = "tls";
    app.env.push(
      { name: "TLS_CERT_FILE", value: "/tls/tls.crt" },
      { name: "TLS_KEY_FILE", value: "/tls/tls.key" },
    );
    pod.volumes.push({ name: "tls", secret: { secretName: "routing-tls", defaultMode: 0o440 } });
    app.volumeMounts.push({ name: "tls", mountPath: "/tls", readOnly: true });
  } else app.env.push({ name: "CONFIG_DIR", value: "/app/config" });
}

function documents(input) {
  return parseAllDocuments(input, { logLevel: "silent" }).map((doc) => {
    if (doc.errors.length) throw new Error("Invalid chart YAML");
    return doc.toJS();
  });
}

export function validationResources(objects, namespace) {
  return objects
    .filter((o) => o.kind === "Gateway" || o.kind === "HTTPRoute")
    .map((o) => ({ ...o, metadata: { ...o.metadata, namespace } }));
}

function render() {
  const objects = documents(readFileSync(0, "utf8"));
  const envoy = gatewayConfig(objects);
  if (process.argv[2] === "routes") {
    const routes = validationResources(objects, process.env.K3S_TEST_NAMESPACE);
    process.stdout.write(routes.map((o) => stringify(o)).join("---\n"));
    return;
  }
  const [policy, pod] = documents(readFileSync(new URL("pod.yaml", import.meta.url), "utf8"));
  policy.spec.ingress = [{ from: [{ podSelector: {} }] }];
  policy.spec.egress = [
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
    // Permit public-internet-only HTTP/HTTPS egress for fixtures that fetch
    // external origins while blocking cluster, LAN, link-local, CGNAT, and
    // loopback ranges to keep namespace/cluster/metadata isolation intact.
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
  ];
  pod.metadata.labels = { role: "gateway" };
  pod.spec.terminationGracePeriodSeconds = 5;
  pod.spec.containers.find((c) => c.name === "runtime").command = ["sleep", "1800"];
  const cache = pod.spec.containers.find((c) => c.name === "cache");
  cache.command[cache.command.indexOf("127.0.0.1")] = "0.0.0.0";
  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name: "fixture-cache" },
    spec: { selector: { role: "gateway" }, ports: [{ port: 6379 }] },
  };
  const config = {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: "runtime" },
    data: {
      "envoy.yaml": JSON.stringify(envoy),
      "ca.crt": readFileSync(process.env.K3S_TEST_CA, "utf8"),
      "stats.cjs": readFileSync(new URL("stats.cjs", import.meta.url), "utf8"),
    },
  };
  const retained = objects.filter((o) =>
    ["Deployment", "ConfigMap", "Service", "Secret", "PodDisruptionBudget"].includes(o.kind),
  );
  for (const o of retained) {
    if (o.metadata.namespace && o.metadata.namespace !== process.env.K3S_TEST_NAMESPACE)
      throw new Error("Unexpected namespace");
    if (o.kind === "Deployment") prepareDeployment(o);
  }
  process.stdout.write(
    [policy, service, config, pod, ...retained]
      .map((o) => stringify(o, { lineWidth: 0 }))
      .join("---\n"),
  );
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) render();
