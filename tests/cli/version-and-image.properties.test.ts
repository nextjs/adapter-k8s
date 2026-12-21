import { fc, it } from "@fast-check/vitest";
import { expect } from "vitest";
import { parseEnvoyGatewayImageVersion } from "../../src/cli/envoy-gateway-preflight.js";
import { gkeVersionAtLeast, parseGkeVersion } from "../../src/cli/gke-version.js";
import { assertKubernetesServerVersion } from "../../src/composition-plan/parse.js";
import { assertSafeImageReference } from "../../src/emit/templates/utils.js";

const component = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER });
const unsafeComponent = fc.bigInt({ min: 1n << 53n, max: 1n << 64n });

it.prop([component, component, component, component])(
  "GKE version components round-trip through the full safe-integer range",
  (major, minor, patch, build) => {
    const version = `${major}.${minor}.${patch}-gke.${build}-rc1`;
    expect(parseGkeVersion(version)).toEqual({ major, minor, patch, build });
    expect(gkeVersionAtLeast(version, version)).toBe(true);
  },
);

it.prop([unsafeComponent, fc.integer({ min: 0, max: 2 })])(
  "GKE reports unknown when a version component loses precision",
  (value, index) => {
    const parts = [1n, 35n, 2n];
    parts[index] = value;
    expect(parseGkeVersion(`${parts.join(".")}-gke.1751000`)).toBeNull();
  },
);

it.prop([unsafeComponent])(
  "Envoy Gateway detection never reports a rounded patch version",
  (patch) => {
    expect(parseEnvoyGatewayImageVersion(`envoyproxy/gateway:v1.8.${patch}`)).toBeNull();
  },
);

it.prop([unsafeComponent])(
  "Kubernetes server versions reject unrepresentable components before comparison",
  (patch) => {
    expect(() => assertKubernetesServerVersion(`v1.35.${patch}-gke.1`, "1.35.0")).toThrow(
      /Kubernetes server version/,
    );
  },
);

it.prop([fc.integer({ min: 1, max: 256 })], { examples: [[128], [129]] })(
  "numeric tags on unqualified images respect the 128-character tag limit",
  (length) => {
    const image = "app:" + "1".repeat(length);
    if (length <= 128) expect(() => assertSafeImageReference(image)).not.toThrow();
    else expect(() => assertSafeImageReference(image)).toThrow(/Invalid image reference/);
    expect(() => assertSafeImageReference(image + ":latest")).toThrow(/Invalid image reference/);
  },
);

it.prop([
  fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/),
  fc.integer({ min: 1, max: 65535 }),
  fc.boolean(),
])("tagged images may include both a registry port and a digest", (tag, port, pin) => {
  const digest = pin ? "@sha256:" + "a".repeat(64) : "";
  expect(() => assertSafeImageReference(`localhost:${port}/app:${tag}${digest}`)).not.toThrow();
});
