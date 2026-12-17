// Check one generated HTTPS release against Envoy Gateway's live status.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function checkGateway(items, release, routing = "native") {
  function resource(kind, suffix) {
    const name = release + "-" + suffix;
    const matches = items.filter((o) => o.kind === kind && o.metadata.name === name);
    if (matches.length !== 1 || matches[0].metadata.deletionTimestamp)
      throw new Error("Expected one live " + kind + " " + name);
    return matches[0];
  }
  function requireConditions(obj, status, ...types) {
    const generation = obj.metadata.generation;
    for (const type of types) {
      if (
        !Number.isInteger(generation) ||
        !status?.conditions?.some(
          (c) => c.type === type && c.status === "True" && c.observedGeneration === generation,
        )
      ) {
        throw new Error(obj.metadata.name + " requires " + type + " at generation " + generation);
      }
    }
  }
  const gateway = resource("Gateway", "gateway");
  if (gateway.spec.gatewayClassName !== "adapter-lab")
    throw new Error("Expected adapter-lab GatewayClass");
  requireConditions(gateway, gateway.status, "Accepted", "Programmed");
  if (!gateway.status.addresses?.some((address) => address.value))
    throw new Error("Gateway has no address");
  for (const name of ["http", "https"]) {
    const listener = gateway.status.listeners?.find((l) => l.name === name);
    requireConditions(gateway, listener, "Accepted", "Programmed", "ResolvedRefs");
    if (!(listener.attachedRoutes > 0)) throw new Error("No route attached to " + name);
  }
  function checkBinding(obj, sectionName) {
    const route = obj.kind === "HTTPRoute";
    const statuses = route ? obj.status?.parents : obj.status?.ancestors;
    const bindings = statuses?.filter((s) => {
      const ref = route ? s.parentRef : s.ancestorRef;
      return (
        s.controllerName === "adapter-k8s.dev/lab-gateway" &&
        obj.metadata.namespace === gateway.metadata.namespace &&
        ref?.name === gateway.metadata.name &&
        (ref.namespace ?? obj.metadata.namespace) === gateway.metadata.namespace &&
        (ref.group ?? "gateway.networking.k8s.io") === "gateway.networking.k8s.io" &&
        (ref.kind ?? "Gateway") === "Gateway" &&
        ref.sectionName === sectionName
      );
    });
    if (bindings?.length !== 1)
      throw new Error(obj.metadata.name + " requires one matching Gateway binding");
    requireConditions(obj, bindings[0], "Accepted", ...(route ? ["ResolvedRefs"] : []));
  }
  checkBinding(resource("HTTPRoute", "http-redirect"), "http");
  checkBinding(resource("HTTPRoute", "routes"), "https");
  if (routing === "portable") {
    if (
      items.some(
        (o) =>
          ["EnvoyExtensionPolicy", "ClientTrafficPolicy"].includes(o.kind) &&
          o.metadata.name.startsWith(release + "-"),
      )
    )
      throw new Error("Unexpected native policy in portable mode");
    return;
  }
  checkBinding(resource("EnvoyExtensionPolicy", "routing-extproc"), "https");
  checkBinding(resource("ClientTrafficPolicy", "client-traffic"));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error("Pass the Helm release name");
  checkGateway(JSON.parse(readFileSync(0, "utf8")).items, process.argv[2], process.argv[3]);
  console.log("Gateway, listeners, routes and policies reconciled");
}
