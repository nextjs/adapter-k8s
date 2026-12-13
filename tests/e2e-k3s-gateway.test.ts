import { readFileSync } from "node:fs";
import { parse, parseAllDocuments } from "yaml";
import { expect, it } from "vitest";
import { checkGateway } from "../scripts/k3s/check-gateway.mjs";

const controllerName = "adapter-k8s.dev/lab-gateway";
function fixture() {
  const parent = {
    name: "probe-gateway",
    namespace: "test",
    kind: "Gateway",
    group: "gateway.networking.k8s.io",
  };
  const conditions = (...types: string[]) =>
    types.map((type) => ({ type, status: "True", observedGeneration: 2 }));
  const metadata = (name: string) => ({ name: "probe-" + name, namespace: "test", generation: 2 });
  const listeners = ["http", "https"].map((name) => ({
    name,
    attachedRoutes: 1,
    conditions: conditions("Accepted", "Programmed", "ResolvedRefs"),
  }));
  const gateway = {
    kind: "Gateway",
    metadata: metadata("gateway"),
    spec: { gatewayClassName: "adapter-lab" },
    status: {
      addresses: [{ value: "10.0.0.1" }],
      conditions: conditions("Programmed", "Accepted"),
      listeners,
    },
  };
  const routes = ["http-redirect", "routes"].map((name, i) => ({
    kind: "HTTPRoute",
    metadata: metadata(name),
    status: {
      parents: [
        {
          controllerName,
          parentRef: { ...parent, sectionName: listeners[i]!.name },
          conditions: conditions("Accepted", "ResolvedRefs"),
        },
      ],
    },
  }));
  const policies = ["EnvoyExtensionPolicy", "ClientTrafficPolicy"].map((kind, i) => ({
    kind,
    metadata: metadata(i ? "client-traffic" : "routing-extproc"),
    status: {
      ancestors: [
        {
          controllerName,
          ancestorRef: { ...parent, sectionName: i ? undefined : "https" },
          conditions: conditions("Accepted"),
        },
      ],
    },
  }));
  return { items: [gateway, ...routes, ...policies], gateway, routes, policies };
}

it("checks both listeners and all controller attachments for the lab release", () => {
  expect(() => checkGateway(fixture().items, "probe")).not.toThrow();
});

it.each([
  (f: ReturnType<typeof fixture>) => f.items.pop(),
  (f: ReturnType<typeof fixture>) => f.gateway.status.addresses.pop(),
  (f: ReturnType<typeof fixture>) =>
    f.routes[0]!.status.parents.push(f.routes[0]!.status.parents[0]!),
  (f: ReturnType<typeof fixture>) => (f.gateway.status.listeners[1]!.attachedRoutes = 0),
  (f: ReturnType<typeof fixture>) =>
    (f.routes[0]!.status.parents[0]!.conditions[1]!.observedGeneration = 1),
  (f: ReturnType<typeof fixture>) =>
    (f.routes[1]!.status.parents[0]!.parentRef.sectionName = "http"),
  (f: ReturnType<typeof fixture>) => (f.policies[0]!.status.ancestors[0]!.controllerName = "other"),
  (f: ReturnType<typeof fixture>) =>
    (f.policies[1]!.status.ancestors[0]!.ancestorRef.namespace = "other"),
])("rejects missing, stale or unrelated status %#", (mutate) => {
  const f = fixture();
  mutate(f);
  expect(() => checkGateway(f.items, "probe")).toThrow();
});

it("keeps lab controller inputs opt-in and proxy Services internal", () => {
  const config = parse(readFileSync("scripts/k3s/controller.yaml", "utf8"));
  const [proxy, klass] = parseAllDocuments(
    readFileSync("scripts/k3s/gateway-class.yaml", "utf8"),
  ).map((d) => d.toJS());
  expect(config.config.envoyGateway.provider.kubernetes.watch).toEqual({
    type: "NamespaceSelector",
    namespaceSelector: { matchLabels: { "adapter-k8s.dev/gateway": "lab" } },
  });
  expect(config.config.envoyGateway.gateway.controllerName).toBe(controllerName);
  expect(klass.spec.controllerName).toBe(controllerName);
  expect(klass.spec.parametersRef).toMatchObject(proxy.metadata);
  expect(proxy.spec.provider.kubernetes.envoyService.type).toBe("ClusterIP");
  expect(config.topologyInjector.enabled).toBe(false);
  expect(config.crds.enabled).toBe(false);
});

it("requires a portable gateway to have both routes and no native policies", () => {
  const f = fixture();
  expect(() => checkGateway(f.items, "probe", "portable")).toThrow();
  f.items.splice(3);
  expect(() => checkGateway(f.items, "probe", "portable")).not.toThrow();
  f.items.pop();
  expect(() => checkGateway(f.items, "probe", "portable")).toThrow();
});
