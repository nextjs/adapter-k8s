// tests/cli/parse-args.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { parseArgs, resolveCliReleaseName, validateEmitCliFlags } from "../../src/cli/index.js";

const argv = (...args: string[]) => ["node", "adapter-k8s", ...args];

describe("parseArgs", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it("parses the command", () => {
    expect(parseArgs(argv("deploy")).command).toBe("deploy");
    expect(parseArgs(argv()).command).toBe("help");
  });

  it("boolean flags never consume the following argument", () => {
    // Regression: `--dry-run foo` used to store "foo" as the flag's value, and since
    // consumers check `flags["dry-run"] === true`, the stray positional silently
    // DISABLED dry-run — the dangerous direction for destroy/deploy.
    const { flags } = parseArgs(argv("destroy", "--dry-run", "foo"));
    expect(flags["dry-run"]).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('"foo"'));
  });

  it("supports the --flag=value form", () => {
    // Regression: `--project-id=x` used to register a flag literally named
    // "project-id=x" that no consumer reads.
    const { flags } = parseArgs(argv("init", "--project-id=my-proj", "--region=europe-west1"));
    expect(flags["project-id"]).toBe("my-proj");
    expect(flags["region"]).toBe("europe-west1");
    expect(flags["project-id=my-proj"]).toBeUndefined();
  });

  it("supports the --flag value form", () => {
    const { flags } = parseArgs(argv("init", "--project-id", "my-proj", "--namespace", "apps"));
    expect(flags["project-id"]).toBe("my-proj");
    expect(flags["namespace"]).toBe("apps");
  });

  it("value flags hard-error when the value is missing", () => {
    expect(() => parseArgs(argv("init", "--project-id"))).toThrow(/requires a value/);
    // A following flag must not be swallowed as the value.
    expect(() => parseArgs(argv("init", "--project-id", "--dry-run"))).toThrow(/requires a value/);
    expect(() => parseArgs(argv("init", "--host="))).toThrow(/non-empty value/);
  });

  it("recognizes every boolean flag used by the commands", () => {
    const { flags } = parseArgs(
      argv(
        "deploy",
        "--dry-run",
        "--skip-build",
        "--skip-push",
        "--skip-cleanup",
        "--yes",
        "-y",
        "--allow-no-network-policy",
        "--standard",
      ),
    );
    expect(flags["dry-run"]).toBe(true);
    expect(flags["skip-build"]).toBe(true);
    expect(flags["skip-push"]).toBe(true);
    expect(flags["skip-cleanup"]).toBe(true);
    expect(flags["yes"]).toBe(true);
    expect(flags["y"]).toBe(true);
    expect(flags["allow-no-network-policy"]).toBe(true);
    expect(flags["standard"]).toBe(true);
  });

  it("recognizes the emit flags (GitOps PR1)", () => {
    const { command, flags } = parseArgs(
      argv("emit", "--first-deploy", "--secrets", "external", "--skip-push"),
    );
    expect(command).toBe("emit");
    expect(flags["first-deploy"]).toBe(true);
    expect(flags["secrets"]).toBe("external");
    expect(flags["skip-push"]).toBe(true);
  });

  it("parses --previous-build and the deploy --render-only alias", () => {
    const { command, flags } = parseArgs(
      argv("deploy", "--render-only", "--previous-build=abc123"),
    );
    expect(command).toBe("deploy");
    expect(flags["render-only"]).toBe(true);
    expect(flags["previous-build"]).toBe("abc123");
    // Value flag discipline: a missing value is a hard error, never a silent boolean —
    // a --previous-build that parsed as `true` would defeat the N20 fail-closed pinning.
    expect(() => parseArgs(argv("emit", "--previous-build"))).toThrow(/requires a value/);
  });

  it("parses --previous-bundle as a value flag (split app/cluster repos — gap #7)", () => {
    const { flags } = parseArgs(
      argv("emit", "--previous-bundle", "../cluster-repo/apps/myapp/.k8s-adapter/gitops"),
    );
    expect(flags["previous-bundle"]).toBe("../cluster-repo/apps/myapp/.k8s-adapter/gitops");
    // Same value-flag discipline: a bare flag is a hard error, never a silent boolean.
    expect(() => parseArgs(argv("emit", "--previous-bundle"))).toThrow(/requires a value/);
  });

  it("parses --cutover and --cutover-image (GitOps PR2)", () => {
    const { flags } = parseArgs(
      argv(
        "emit",
        "--cutover",
        "job",
        "--cutover-image",
        `ghcr.io/next-community/adapter-k8s-cutover@sha256:${"c".repeat(64)}`,
      ),
    );
    expect(flags["cutover"]).toBe("job");
    expect(flags["cutover-image"]).toBe(
      `ghcr.io/next-community/adapter-k8s-cutover@sha256:${"c".repeat(64)}`,
    );
    expect(() => parseArgs(argv("emit", "--cutover-image"))).toThrow(/requires a value/);
  });

  it("rejects --dry-run on emit and deploy --render-only rather than silently running build/push", () => {
    const emitParsed = parseArgs(argv("emit", "--dry-run"));
    expect(() => validateEmitCliFlags(emitParsed.command, emitParsed.flags)).toThrow(
      /--dry-run is not supported with emit/,
    );
    const renderOnlyParsed = parseArgs(argv("deploy", "--render-only", "--dry-run"));
    expect(() => validateEmitCliFlags(renderOnlyParsed.command, renderOnlyParsed.flags)).toThrow(
      /--dry-run is not supported with deploy --render-only/,
    );
  });

  it("boolean flags reject an inline value with a warning but stay enabled", () => {
    // `--dry-run=false` must NOT disable dry-run — failing safe beats guessing intent.
    const { flags } = parseArgs(argv("destroy", "--dry-run=false"));
    expect(flags["dry-run"]).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("boolean flag"));
  });

  it("warns on unknown flags and does not record or consume anything for them", () => {
    const { flags } = parseArgs(argv("deploy", "--frobnicate", "extra"));
    expect(flags["frobnicate"]).toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("unknown flag --frobnicate"));
    // The following arg is NOT consumed as the unknown flag's value.
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('"extra"'));
  });

  it("warns on unknown short flags", () => {
    const { flags } = parseArgs(argv("destroy", "-z"));
    expect(flags["z"]).toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("unknown flag -z"));
  });

  it("value flags accept values that follow the = sign even when they start with -", () => {
    const { flags } = parseArgs(argv("emulate", "--port=9090"));
    expect(flags["port"]).toBe("9090");
  });

  it("--help / -h route to the help command instead of running the real command", () => {
    // Regression: --help/-h were recognized boolean flags that no command consumed, so
    // `adapter-k8s deploy --help` dispatched a REAL deploy.
    expect(parseArgs(argv("deploy", "--help")).command).toBe("help");
    expect(parseArgs(argv("destroy", "-h")).command).toBe("help");
    expect(parseArgs(argv("--help")).command).toBe("--help"); // main() maps this case itself
  });

  it("--port is range-validated at the boundary", () => {
    // Regression: parseInt("abc", 10) is NaN and used to flow into emulate's Envoy
    // listener config with no error at all.
    expect(() => parseArgs(argv("emulate", "--port", "abc"))).toThrow(
      /integer between 1 and 65535/,
    );
    expect(() => parseArgs(argv("emulate", "--port=0"))).toThrow(/between 1 and 65535/);
    expect(() => parseArgs(argv("emulate", "--port=70000"))).toThrow(/between 1 and 65535/);
    expect(parseArgs(argv("emulate", "--port", "8080")).flags["port"]).toBe("8080");
  });
});

describe("resolveCliReleaseName", () => {
  it("prefers the verified composition plan over stale infrastructure", () => {
    expect(
      resolveCliReleaseName({
        composition: "portable-release",
        infrastructure: "legacy-release",
        directoryDefault: "checkout-name",
      }),
    ).toBe("portable-release");
  });

  it("keeps an explicit operator selection authoritative", () => {
    expect(
      resolveCliReleaseName({
        explicit: "selected-release",
        composition: "built-release",
        infrastructure: "legacy-release",
        directoryDefault: "checkout-name",
      }),
    ).toBe("selected-release");
  });
});

it("requires a specific interrupted rollback for --resume-warmup", () => {
  const key = "adapter-k8s.io/warm-" + "a".repeat(32);
  expect(parseArgs(argv("rollback", "--resume-warmup", key)).flags["resume-warmup"]).toBe(key);
  for (const args of [
    ["rollback", "--resume-warmup"],
    ["deploy", "--resume-warmup", key],
    ["rollback", "--resume-warmup", "true"],
    ["rollback", "--resume-warmup", key, "--dry-run"],
  ]) {
    expect(() => parseArgs(argv(...args))).toThrow(/resume-warmup/);
  }
});
