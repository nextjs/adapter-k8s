import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function checkRollout({
  state,
  cluster,
  expected,
  previous,
  images,
  selectors,
  pods,
  lastGeneration,
  portable = false,
}) {
  assert.deepEqual(cluster, state, "local and cluster state diverged");
  assert.equal(state.buildId, expected);
  assert.equal(state.previousBuildId, previous);
  assert.ok(Number.isSafeInteger(state.generation) && state.generation > lastGeneration);
  const secondary = Object.hasOwn(images, "secondary");
  assert.deepEqual(selectors, Array(secondary ? 3 : 2).fill(expected), "active selectors");
  const workloads = [
    ["pool", "pool-server", "default"],
    ["routing", "routing-service", "routing-service"],
  ];
  if (secondary) workloads.push(["secondary", "pool-server", "secondary"]);
  for (const [role, name, component] of workloads) {
    if (portable && role === "routing") {
      assert.ok(
        !pods.some((p) => p.spec.containers.some((c) => c.name === name)),
        "unexpected portable routing service",
      );
      continue;
    }
    const nodes = new Set();
    assert.match(images[role], /@sha256:[a-f0-9]{64}$/);
    for (const pod of pods) {
      const container = pod.spec.containers.find((c) => c.name === name);
      if (!container || pod.metadata.deletionTimestamp) continue;
      if (secondary && pod.metadata.labels["app.kubernetes.io/component"] !== component) continue;
      assert.equal(container.image, images[role], pod.metadata.name);
      const running = pod.status.containerStatuses?.find((c) => c.name === name);
      assert.equal(running?.imageID, images[role], pod.metadata.name + " running image");
      assert.ok(
        pod.spec.nodeName &&
          pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"),
        pod.metadata.name,
      );
      nodes.add(pod.spec.nodeName);
    }
    assert.ok(nodes.size >= 2, role + " needs ready replicas on two nodes");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, last, registry] = process.argv.slice(2);
  const read = (file) => readFileSync(file, "utf8").trim();
  const expected = read(version + ".id");
  const items = JSON.parse(readFileSync(0, "utf8")).items;
  const state = JSON.parse(read(".k8s-adapter/state.json"));
  const cluster = JSON.parse(
    items.find((o) => o.kind === "ConfigMap" && o.metadata.name === "probe-adapter-state").data[
      "state.json"
    ],
  );
  const key = "app.kubernetes.io/version";
  const portable = process.env.LAB_ROUTING === "portable";
  const secondary = process.env.LAB_SECONDARY === "1";
  const services = ["default", "origin"];
  if (secondary) services.push("secondary");
  checkRollout({
    portable,
    state,
    cluster,
    expected,
    lastGeneration: last ? Number(read("generation")) : 0,
    previous: last ? read(last + ".id") : null,
    images: {
      pool: registry + "/nextjs-app-default@" + read(version + ".pool"),
      ...(secondary
        ? { secondary: registry + "/nextjs-app-secondary@" + read(version + ".secondary") }
        : {}),
      routing: portable ? undefined : registry + "/routing-service@" + read(version + ".routing"),
    },
    selectors: services.map((name) => {
      const { selector } = items.find(
        (o) => o.kind === "Service" && o.metadata.name === "probe-" + name,
      ).spec;
      assert.equal(selector["app.kubernetes.io/component"], name === "origin" ? "default" : name);
      return selector[key];
    }),
    pods: items.filter(
      (o) =>
        o.kind === "Pod" &&
        o.metadata.labels?.["app.kubernetes.io/name"] === "probe" &&
        (o.metadata.labels["app.kubernetes.io/component"] === "routing-service" ||
          o.metadata.labels[key] === expected),
    ),
  });
  writeFileSync("generation", String(state.generation));
  console.log(version, "verified on multiple nodes, generation", state.generation);
}

// A nonzero CLI exit alone could mean an unrelated failure before Helm even ran.
export function checkStalledPool(deployment, pods, build, pool = "default") {
  assert.equal(deployment.metadata.name, "probe-" + pool + "-" + build);
  assert.equal(deployment.status.observedGeneration, deployment.metadata.generation);
  assert.ok(
    deployment.status.conditions.some(
      (c) =>
        c.type === "Progressing" && c.status === "False" && c.reason === "ProgressDeadlineExceeded",
    ),
  );
  assert.equal(pods.length, deployment.spec.replicas);
  assert.ok(pods.length >= 2);
  for (const pod of pods) {
    assert.ok(!pod.metadata.deletionTimestamp);
    assert.equal(pod.metadata.labels["app.kubernetes.io/version"], build);
    assert.equal(pod.metadata.labels["app.kubernetes.io/component"], pool);
    assert.deepEqual(pod.spec.readinessGates, [{ conditionType: "adapter-k8s.dev/hold" }]);
    assert.ok(
      pod.status.conditions.some((c) => c.type === "ContainersReady" && c.status === "True"),
    );
    assert.ok(
      pod.status.conditions.some(
        (c) => c.type === "Ready" && c.status === "False" && c.reason === "ReadinessGatesNotReady",
      ),
    );
  }
}

// These are unrendered Helm templates. Refuse to edit if a chart change has
// moved, duplicated or removed the intended test-only insertion point.
export function injectRolloutFault(template, mode, green) {
  function edit(pattern, replacement) {
    assert.equal(
      template.match(pattern)?.length,
      1,
      "Expected one chart fault injection point: " + pattern,
    );
    template = template.replace(pattern, replacement);
  }
  edit(/^  minReadySeconds: 30$/gm, "$&\n  progressDeadlineSeconds: 50");
  if (mode === "stall-pool" || mode === "stall-secondary") {
    edit(
      /^      automountServiceAccountToken: false$/gm,
      "$&\n      readinessGates: [{conditionType: adapter-k8s.dev/hold}]",
    );
  } else if (mode === "stall-routing") {
    // The registry is empty at startup. No image will have this digest.
    edit(
      /^(          image: "[^"\n]*\/routing-service)\{\{[^\n]*"$/gm,
      "$1@sha256:" + "0".repeat(64) + '"',
    );
  } else if (mode === "stall-partial") {
    assert.match(green, /^[a-z0-9-]+$/);
    // The CLI reverts the image and NEXT_BUILD_ID on failure. Never hold that
    // restored revision behind a readiness condition meant for green.
    edit(
      /^          readinessProbe:\n            httpGet:\n              path: \/readyz\n              port: 8081$/gm,
      `          readinessProbe:
            exec:
              command:
                - node
                - -e
                - |
                  if(process.env.NEXT_BUILD_ID === "${green}" && !require("node:fs").existsSync("/tmp/lab-ready")) process.exit(1);
                  fetch("http://127.0.0.1:8081/readyz").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1));`,
    );
  } else throw new Error("Unknown rollout fault");
  return template;
}
