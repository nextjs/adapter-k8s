import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  renderNetworkPolicies,
  GFE_PROXY_CIDRS,
  HEALTH_CHECK_PROBE_CIDRS,
  STRICT_INGRESS_CIDRS,
} from "../../../src/emit/templates/network-policy.js";
import { sanitizeK8sName } from "../../../src/emit/templates/utils.js";

type Values = { podCidrs?: string[]; strict?: boolean; nodeCidrs?: string[] };

// Minimal evaluator for the helm constructs this template emits: the top-level
// `{{- if or .podCidrs .strict }}` guard, the `{{- if and .strict (not .nodeCidrs) }}`
// + `{{- fail }}` guard, the `{{- if .strict }}…{{- else }}…{{- end }}` posture switch,
// and `{{- range }}` loops over the CIDR lists. (`{{-` trims the adjacent newline, which
// is mirrored by dropping directive lines entirely.) The SAME template is also rendered
// by real helm in the helm-gated describe at the bottom of this file — that is what
// keeps this stand-in honest.
function helmRender(template: string, values: Values = {}): string {
  const v = { podCidrs: [] as string[], strict: false, nodeCidrs: [] as string[], ...values };
  const lookup = (p: string): string[] | boolean => {
    const m = /^\.Values\.global\.networkPolicy\.(podCidrs|strict|nodeCidrs)$/.exec(p);
    if (!m) throw new Error(`unsupported helm path in template: ${p}`);
    return v[m[1] as "podCidrs" | "strict" | "nodeCidrs"];
  };
  const truthy = (x: string[] | boolean) => (Array.isArray(x) ? x.length > 0 : x === true);
  const cond = (expr: string, current?: string): boolean => {
    let m: RegExpExecArray | null;
    if (expr === 'contains ":" .') return current?.includes(":") === true;
    if (expr === 'not (contains ":" .)') return current?.includes(":") !== true;
    if (expr.startsWith('regexMatch "(^|,)[^,:]+/[0-9]+(,|$)"')) {
      return v.podCidrs.some((cidr) => !cidr.includes(":"));
    }
    if (expr === 'contains ":" (join "," .Values.global.networkPolicy.podCidrs)') {
      return v.podCidrs.some((cidr) => cidr.includes(":"));
    }
    if ((m = /^or (\S+) (\S+)$/.exec(expr))) return truthy(lookup(m[1]!)) || truthy(lookup(m[2]!));
    if ((m = /^and (\S+) \(not (\S+)\)$/.exec(expr)))
      return truthy(lookup(m[1]!)) && !truthy(lookup(m[2]!));
    return truthy(lookup(expr));
  };

  const lines = template.split("\n");
  let i = 0;
  const block = (emit: boolean, current?: string): { out: string[]; term: "end" | "else" } => {
    const out: string[] = [];
    while (i < lines.length) {
      const line = lines[i]!;
      const m = /^\{\{-\s*(if|else|end|range|fail)\s*(.*?)\s*\}\}$/.exec(line);
      if (!m) {
        if (emit) out.push(line);
        i++;
        continue;
      }
      const kw = m[1]!;
      const arg = m[2]!;
      i++;
      if (kw === "end") return { out, term: "end" };
      if (kw === "else") return { out, term: "else" };
      if (kw === "fail") {
        if (emit) throw new Error(JSON.parse(arg) as string);
        continue;
      }
      if (kw === "if") {
        const take = emit && cond(arg, current);
        const first = block(take, current);
        if (first.term === "else") {
          const second = block(emit && !cond(arg, current), current);
          out.push(...(take ? first.out : second.out));
        } else {
          out.push(...first.out);
        }
        continue;
      }
      // range
      const bodyStart = i;
      block(false, current); // scan to the matching end
      const endIdx = i;
      if (emit) {
        for (const item of lookup(arg) as string[]) {
          i = bodyStart;
          out.push(
            ...block(true, item).out.map((l) => l.replace("{{ . | quote }}", JSON.stringify(item))),
          );
        }
      }
      i = endIdx;
      continue;
    }
    return { out, term: "end" };
  };

  const { out } = block(true);
  // The template's trailing newline leaves a blank line after the top-level `{{- end }}`;
  // helm emits no document at all in that case.
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.length === 0 ? "" : `${out.join("\n")}\n`;
}

/** Every `cidr:` value in a rendered document, in order. */
function cidrsOf(doc: string): string[] {
  return [...doc.matchAll(/^\s*(?:cidr: |- )"?((?:\d|2[0-9a-f]|[0-9a-f]*:)[^"\n]*\/\d+)"?$/gm)].map(
    (m) => m[1]!,
  );
}

/** The `- ipBlock:\n cidr: X` values of one ingress rule block. */
function ipBlocksOf(ruleBlock: string): string[] {
  return [...ruleBlock.matchAll(/- ipBlock:\n\s+cidr: "?([^"\n]+)"?/g)].map((m) => m[1]!);
}

/** Split a policy document's `ingress:` section into its `- from:` rules. */
function ingressRules(doc: string): string[] {
  const body = doc.slice(doc.indexOf("\n  ingress:\n") + "\n  ingress:\n".length);
  return body
    .split(/\n(?=    - from:)/)
    .map((r) => r.trim())
    .filter((r) => r.startsWith("- from:"));
}

describe("renderNetworkPolicies — documented ingress ranges (N19)", () => {
  // These CIDRs are the whole point of the strict posture; a future edit must not widen
  // them without changing this test (and re-reading the docs cited in N19).
  //   https://docs.cloud.google.com/load-balancing/docs/firewall-rules
  //   https://docs.cloud.google.com/load-balancing/docs/health-check-concepts
  it("pins the GFE proxy ranges for a global external ALB with zonal NEG backends", () => {
    expect([...GFE_PROXY_CIDRS]).toEqual(["35.191.0.0/16", "130.211.0.0/22", "2600:2d00:1:1::/64"]);
  });

  it("pins the health-check prober ranges for GFE-based load balancers", () => {
    expect([...HEALTH_CHECK_PROBE_CIDRS]).toEqual(["35.191.0.0/16", "2600:2d00:1:b029::/64"]);
  });

  it("emits the de-duplicated union, and nothing broader", () => {
    expect([...STRICT_INGRESS_CIDRS]).toEqual([
      "35.191.0.0/16",
      "130.211.0.0/22",
      "2600:2d00:1:1::/64",
      "2600:2d00:1:b029::/64",
    ]);
    // No duplicates, and no range wider than the documented ones (a /0 or a private
    // supernet slipping in here would silently reopen the policy).
    expect(new Set(STRICT_INGRESS_CIDRS).size).toBe(STRICT_INGRESS_CIDRS.length);
    for (const cidr of STRICT_INGRESS_CIDRS) {
      expect(cidr).not.toMatch(/\/0$/);
      expect(cidr).not.toMatch(/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/);
    }
  });
});

describe("renderNetworkPolicies — default (broad) posture", () => {
  it("wraps the whole file in a podCidrs-or-strict guard so empty values render nothing", () => {
    const template = renderNetworkPolicies({ releaseName: "my-app", poolNames: ["ssr"] });
    expect(template).toMatch(
      /^\{\{- if or \.Values\.global\.networkPolicy\.podCidrs \.Values\.global\.networkPolicy\.strict \}\}/,
    );
    expect(template).toMatch(/\{\{- end \}\}\n?$/);
    expect(helmRender(template, {})).toBe("");
  });

  it("renders a routing-service policy allowing only non-pod (LB/health-check) ingress", () => {
    const template = renderNetworkPolicies({ releaseName: "my-app", poolNames: ["ssr"] });
    const yaml = helmRender(template, { podCidrs: ["10.8.0.0/14", "10.12.0.0/14"] });

    const routingDoc = yaml.slice(0, yaml.indexOf("---"));
    expect(routingDoc).toContain("kind: NetworkPolicy");
    expect(routingDoc).toContain("name: my-app-routing-service");
    // Selects the routing-service pods by their deployment labels.
    expect(routingDoc).toMatch(
      /podSelector:\n    matchLabels:\n      app\.kubernetes\.io\/name: "my-app"\n      app\.kubernetes\.io\/component: routing-service/,
    );
    // Ingress from anywhere EXCEPT the pod CIDRs (LB + Google health checks arrive with
    // non-pod source IPs; in-cluster pods are blocked).
    expect(routingDoc).toContain("cidr: 0.0.0.0/0");
    expect(routingDoc).toContain("except:");
    expect(routingDoc).toContain('- "10.8.0.0/14"');
    expect(routingDoc).toContain('- "10.12.0.0/14"');
    // Fail closed for IPv6 when no IPv6 pod CIDR is supplied (never emit an un-excepted ::/0).
    expect(routingDoc).not.toContain('cidr: "::/0"');
    // Only the ports the routing service serves: gRPC 8443 + health 8081.
    expect(routingDoc).toContain("port: 8443");
    expect(routingDoc).toContain("port: 8081");
    expect(routingDoc).not.toContain("port: 3000");
    // No pod-to-pod allowance for the ext_proc tier.
    expect(routingDoc).not.toContain("podSelector:\n        ");
  });

  it("renders one policy per pool with the LB rule UNION a sibling-podSelector rule", () => {
    const template = renderNetworkPolicies({ releaseName: "my-app", poolNames: ["ssr", "api"] });
    const yaml = helmRender(template, { podCidrs: ["10.8.0.0/14"] });

    const docs = yaml.split("\n---\n").filter((d) => d.includes("kind: NetworkPolicy"));
    // routing-service + one per pool
    expect(docs).toHaveLength(3);

    const poolDoc = docs.find((d) => d.includes("name: my-app-ssr"))!;
    expect(poolDoc).toBeDefined();
    expect(poolDoc).toContain('app.kubernetes.io/component: "ssr"');
    // Rule (a): LB traffic — same ipBlock-except-CIDRs as the routing tier.
    expect(poolDoc).toContain("- ipBlock:");
    expect(poolDoc).toContain("cidr: 0.0.0.0/0");
    expect(poolDoc).toContain('- "10.8.0.0/14"');
    // Rule (b): cross-pool proxy traffic comes from SIBLING POOL pods (proxyToPool) —
    // one podSelector per pool component of this release. Both `from` entries form a union.
    expect(poolDoc).toMatch(
      /- podSelector:\n            matchLabels:\n              app\.kubernetes\.io\/name: "my-app"\n              app\.kubernetes\.io\/component: "ssr"/,
    );
    expect(poolDoc).toMatch(
      /- podSelector:\n            matchLabels:\n              app\.kubernetes\.io\/name: "my-app"\n              app\.kubernetes\.io\/component: "api"/,
    );
    // The routing service never originates pool traffic: its component must NOT be
    // allowed into pools (a compromised ext_proc pod can't reach the dataplane directly).
    const podSelectorBlocks =
      poolDoc.match(/- podSelector:[\s\S]*?(?=\n        - |\n      ports:)/g) ?? [];
    expect(podSelectorBlocks.some((b) => b.includes("component: routing-service"))).toBe(false);
    // Pools serve only 3000.
    expect(poolDoc).toContain("port: 3000");
    expect(poolDoc).not.toContain("port: 8443");

    expect(docs.some((d) => d.includes("name: my-app-api"))).toBe(true);
  });

  it("does NOT name any Google range in the default posture (unchanged behavior)", () => {
    const template = renderNetworkPolicies({ releaseName: "my-app", poolNames: ["ssr"] });
    const yaml = helmRender(template, { podCidrs: ["10.8.0.0/14"] });
    for (const cidr of STRICT_INGRESS_CIDRS) expect(yaml).not.toContain(cidr);
    // Exactly the IPv4 pod CIDR subtraction (no un-excepted ::/0 when no IPv6 pod CIDR is given).
    expect(cidrsOf(yaml)).toEqual(["0.0.0.0/0", "10.8.0.0/14", "0.0.0.0/0", "10.8.0.0/14"]);
  });

  it("keeps IPv4 and IPv6 pod exclusions inside same-family broad blocks", () => {
    const yaml = helmRender(renderNetworkPolicies({ releaseName: "my-app", poolNames: ["ssr"] }), {
      podCidrs: ["10.8.0.0/14", "fd00:10::/64"],
    });
    const routingDoc = yaml.slice(0, yaml.indexOf("---"));
    expect(routingDoc).toMatch(/cidr: 0\.0\.0\.0\/0\n\s+except:\n\s+- "10\.8\.0\.0\/14"/);
    expect(routingDoc).toMatch(/cidr: "::\/0"\n\s+except:\n\s+- "fd00:10::\/64"/);
    expect(routingDoc).not.toMatch(
      /cidr: 0\.0\.0\.0\/0[\s\S]*?- "fd00:10::\/64"[\s\S]*?cidr: "::\/0"/,
    );
  });

  it("renders an IPv6-only broad policy without an un-excepted IPv4 block", () => {
    const yaml = helmRender(renderNetworkPolicies({ releaseName: "my-app", poolNames: ["ssr"] }), {
      podCidrs: ["fd00:10::/64"],
    });
    const routingDoc = yaml.slice(0, yaml.indexOf("---"));
    expect(routingDoc).not.toContain("cidr: 0.0.0.0/0");
    expect(routingDoc).toMatch(/cidr: "::\/0"\n\s+except:\n\s+- "fd00:10::\/64"/);
    expect(routingDoc).not.toContain("except: null");
  });

  it("renders nothing when only nodeCidrs is set (strict is what turns the allowlist on)", () => {
    const template = renderNetworkPolicies({ releaseName: "my-app", poolNames: ["ssr"] });
    expect(helmRender(template, { nodeCidrs: ["10.128.0.0/20"] })).toBe("");
  });
});

describe("renderNetworkPolicies — strict (opt-in) posture", () => {
  const template = () =>
    renderNetworkPolicies({
      releaseName: "my-app",
      poolNames: ["ssr", "api"],
      ingressSources: { cidrs: [...STRICT_INGRESS_CIDRS], podSelectors: [] },
    });
  const strict = (extra: Values = {}) =>
    helmRender(template(), { strict: true, nodeCidrs: ["10.128.0.0/20"], ...extra });

  it("refuses to render without nodeCidrs (kubelet probes come from the node IP)", () => {
    expect(() => helmRender(template(), { strict: true })).toThrow(
      /strict requires global\.networkPolicy\.nodeCidrs/,
    );
    // …and the message points at the fix.
    expect(() => helmRender(template(), { strict: true })).toThrow(
      /nodeCidrs=\{10\.128\.0\.0\/20\}/,
    );
  });

  it("renders without any podCidrs: the allowlist never names the pod range", () => {
    const yaml = strict();
    expect(yaml).toContain("kind: NetworkPolicy");
    expect(yaml).not.toContain("0.0.0.0/0");
    expect(yaml).not.toContain("except:");
  });

  it("routing tier: Google LB ranges reach callouts and readiness; nodes reach health only", () => {
    const yaml = strict();
    const routingDoc = yaml.slice(0, yaml.indexOf("---"));
    const rules = ingressRules(routingDoc);
    expect(rules).toHaveLength(2);

    const [lbRule, kubeletRule] = rules as [string, string];
    expect(ipBlocksOf(lbRule)).toEqual([...STRICT_INGRESS_CIDRS]);
    expect(lbRule).toContain("port: 8443");
    expect(lbRule).toContain("port: 8081");
    // The ext_proc callout is the only thing that may reach the gRPC port; the node
    // range must NOT be able to.
    expect(ipBlocksOf(lbRule)).not.toContain("10.128.0.0/20");

    expect(ipBlocksOf(kubeletRule)).toEqual(["10.128.0.0/20"]);
    expect(kubeletRule).toContain("port: 8081");
    expect(kubeletRule).not.toContain("port: 8443");
    // Still no pod-to-pod allowance for the ext_proc tier.
    expect(routingDoc).not.toContain("podSelector:\n        ");
  });

  it("pools: Google LB ranges + node range + sibling pools, on 3000 only", () => {
    const yaml = strict();
    const docs = yaml.split("\n---\n").filter((d) => d.includes("kind: NetworkPolicy"));
    expect(docs).toHaveLength(3);

    const poolDoc = docs.find((d) => d.includes("name: my-app-ssr"))!;
    const rules = ingressRules(poolDoc);
    // The data port and the kubelet probe port are the same (3000), so pools keep a
    // single rule — the node range cannot be separated out by port here.
    expect(rules).toHaveLength(1);
    expect(ipBlocksOf(rules[0]!)).toEqual([...STRICT_INGRESS_CIDRS, "10.128.0.0/20"]);
    expect(poolDoc).toContain("port: 3000");
    expect(poolDoc).not.toContain("port: 8443");
    // Cross-pool proxying survives the tightening…
    expect(poolDoc).toContain('app.kubernetes.io/component: "ssr"');
    expect(poolDoc).toContain('app.kubernetes.io/component: "api"');
    // …and the routing tier is still not allowed to originate pool traffic.
    const podSelectorBlocks =
      poolDoc.match(/- podSelector:[\s\S]*?(?=\n        - |\n      ports:)/g) ?? [];
    expect(podSelectorBlocks.some((b) => b.includes("component: routing-service"))).toBe(false);
  });

  it("emits every documented range and no other ipBlock than the operator's node range", () => {
    const yaml = strict({ nodeCidrs: ["10.128.0.0/20", "10.129.0.0/20"] });
    const seen = new Set(cidrsOf(yaml));
    expect([...seen].sort()).toEqual(
      [...STRICT_INGRESS_CIDRS, "10.128.0.0/20", "10.129.0.0/20"].sort(),
    );
  });

  it("multiple node CIDRs all expand", () => {
    const yaml = strict({ nodeCidrs: ["10.128.0.0/20", "10.129.0.0/20"] });
    expect(yaml).toContain('cidr: "10.128.0.0/20"');
    expect(yaml).toContain('cidr: "10.129.0.0/20"');
  });

  it("an empty source set renders no 8443 ingress rule", () => {
    const rendered = helmRender(
      renderNetworkPolicies({
        releaseName: "my-app",
        poolNames: ["ssr"],
        ingressSources: { cidrs: [], podSelectors: [] },
      }),
      { strict: true, nodeCidrs: ["10.128.0.0/20"] },
    );
    const routing = rendered.slice(0, rendered.indexOf("---"));
    expect(routing).not.toContain("port: 8443");
    expect(routing).not.toContain("from: null");
    expect(ingressRules(routing)).toHaveLength(1);
    expect(ingressRules(routing)[0]).toContain("port: 8081");
  });
});

describe("renderNetworkPolicies — input validation", () => {
  it("rejects an unsafe releaseName", () => {
    expect(() =>
      renderNetworkPolicies({ releaseName: 'foo";rm -rf /;"', poolNames: ["ssr"] }),
    ).toThrow(/Invalid releaseName/);
  });

  it.each([
    "999.1.1.1/24",
    "10.0.0.0/33",
    "2001:db8::/129",
    "fe80::1%eth0/64",
    "10.0.0.0/24\n- {}",
  ])("rejects malformed ingress CIDR %s", (cidr) => {
    expect(() =>
      renderNetworkPolicies({
        releaseName: "my-app",
        poolNames: ["ssr"],
        ingressSources: { cidrs: [cidr], podSelectors: [] },
      }),
    ).toThrow(/CIDR/i);
  });

  it("quotes validated IPv4 and IPv6 ingress CIDRs", () => {
    const yaml = renderNetworkPolicies({
      releaseName: "my-app",
      poolNames: ["ssr"],
      ingressSources: { cidrs: ["10.0.0.0/24", "2001:db8::/64"], podSelectors: [] },
    });
    expect(yaml).toContain('cidr: "10.0.0.0/24"');
    expect(yaml).toContain('cidr: "2001:db8::/64"');
  });
});

// Renders the template with REAL helm when the binary is present (offline; `helm
// template` needs no cluster). This is what proves the hand-rolled evaluator above
// matches helm's own if/else/range/fail semantics and that the output is valid YAML —
// helm parses every rendered manifest, so a malformed document fails the render.
function helmVersion(): string | null {
  try {
    return execFileSync("helm", ["version", "--short"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

describe.skipIf(!helmVersion())("renderNetworkPolicies — real helm render", () => {
  function render(
    sets: string[],
    ingressSources: Parameters<typeof renderNetworkPolicies>[0]["ingressSources"] = {
      cidrs: [...STRICT_INGRESS_CIDRS],
      podSelectors: [],
    },
  ): { ok: boolean; out: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "np-helm-"));
    try {
      mkdirSync(path.join(dir, "templates"));
      writeFileSync(path.join(dir, "Chart.yaml"), "apiVersion: v2\nname: np\nversion: 0.0.0\n");
      writeFileSync(path.join(dir, "values.yaml"), "global:\n  networkPolicy:\n    podCidrs: []\n");
      writeFileSync(
        path.join(dir, "templates", "network-policy.yaml"),
        renderNetworkPolicies({
          releaseName: "my-app",
          poolNames: ["ssr", "api"],
          ingressSources,
        }),
      );
      const args = ["template", "np", dir];
      for (const s of sets) args.push("--set", s);
      try {
        return { ok: true, out: execFileSync("helm", args, { encoding: "utf8", stdio: "pipe" }) };
      } catch (err) {
        const e = err as { stderr?: Buffer | string; message?: string };
        return { ok: false, out: String(e.stderr ?? e.message ?? "") };
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("renders nothing with the chart defaults", () => {
    const { ok, out } = render([]);
    expect(ok).toBe(true);
    expect(out).not.toContain("kind: NetworkPolicy");
  });

  it("denies the unauthenticated routing port when ingress sources are empty", () => {
    const { ok, out } = render(
      ["global.networkPolicy.strict=true", "global.networkPolicy.nodeCidrs={10.128.0.0/20}"],
      { cidrs: [], podSelectors: [] },
    );
    expect(ok).toBe(true);
    const routingPolicy = out
      .split(/^---$/m)
      .find((document) => document.includes("name: my-app-routing-service\n"));
    expect(routingPolicy).toBeDefined();
    expect(routingPolicy).not.toContain("port: 8443");
    expect(routingPolicy).toContain("port: 8081");
    expect(routingPolicy).toContain('cidr: "10.128.0.0/20"');
  });

  it("admits only the selected proxy pods to the native routing port", () => {
    const { ok, out } = render(
      ["global.networkPolicy.strict=true", "global.networkPolicy.nodeCidrs={10.128.0.0/20}"],
      {
        cidrs: [],
        podSelectors: [
          {
            namespace: "envoy-gateway-system",
            labels: { "gateway.envoyproxy.io/owning-gateway-name": "my-app-gateway" },
          },
        ],
      },
    );
    expect(ok).toBe(true);
    const routingPolicy = out
      .split(/^---$/m)
      .find((document) => document.includes("name: my-app-routing-service\n"));
    expect(routingPolicy).toMatch(
      /- from:\n\s+- podSelector:\n\s+matchLabels:\n\s+gateway\.envoyproxy\.io\/owning-gateway-name: "my-app-gateway"\n\s+namespaceSelector:\n\s+matchLabels:\n\s+kubernetes\.io\/metadata.name: "envoy-gateway-system"\n\s+ports:\n\s+- protocol: TCP\n\s+port: 8443/,
    );
  });

  it("broad posture matches the hand-rolled evaluator byte for byte", () => {
    const { ok, out } = render(["global.networkPolicy.podCidrs={10.17.0.0/17}"]);
    expect(ok).toBe(true);
    const expected = helmRender(
      renderNetworkPolicies({ releaseName: "my-app", poolNames: ["ssr", "api"] }),
      { podCidrs: ["10.17.0.0/17"] },
    );
    // helm prefixes each document with `---\n# Source: …`; strip that framing.
    const docs = out
      .split(/^---\n# Source: [^\n]*\n/m)
      .filter((d) => d.includes("kind: NetworkPolicy"))
      .map((d) => d.trimEnd())
      .join("\n---\n");
    expect(docs).toBe(expected.trimEnd());
  });

  it.each([
    ["IPv4-only", ["10.17.0.0/17"]],
    ["IPv6-only", ["fd00:10::/64"]],
    ["dual-stack", ["10.17.0.0/17", "fd00:10::/64"]],
  ] as const)("renders a family-correct %s broad policy with real helm", (_label, podCidrs) => {
    const { ok, out } = render([`global.networkPolicy.podCidrs={${podCidrs.join(",")}}`]);
    expect(ok).toBe(true);
    expect(out).not.toContain("except: null");
    const expected = helmRender(
      renderNetworkPolicies({ releaseName: "my-app", poolNames: ["ssr", "api"] }),
      { podCidrs: [...podCidrs] },
    );
    const docs = out
      .split(/^---\n# Source: [^\n]*\n/m)
      .filter((doc) => doc.includes("kind: NetworkPolicy"))
      .map((doc) => doc.trimEnd())
      .join("\n---\n");
    expect(docs).toBe(expected.trimEnd());
  });

  it("strict posture matches the hand-rolled evaluator byte for byte", () => {
    const { ok, out } = render([
      "global.networkPolicy.strict=true",
      "global.networkPolicy.nodeCidrs={10.128.0.0/20}",
    ]);
    expect(ok).toBe(true);
    const expected = helmRender(
      renderNetworkPolicies({
        releaseName: "my-app",
        poolNames: ["ssr", "api"],
        ingressSources: { cidrs: [...STRICT_INGRESS_CIDRS], podSelectors: [] },
      }),
      { strict: true, nodeCidrs: ["10.128.0.0/20"] },
    );
    const docs = out
      .split(/^---\n# Source: [^\n]*\n/m)
      .filter((d) => d.includes("kind: NetworkPolicy"))
      .map((d) => d.trimEnd())
      .join("\n---\n");
    expect(docs).toBe(expected.trimEnd());
    expect(docs).toContain('cidr: "35.191.0.0/16"');
    expect(docs).not.toContain("0.0.0.0/0");
  });

  it("strict empty sources are valid YAML and deny routing data traffic", () => {
    const { ok, out } = render(
      ["global.networkPolicy.strict=true", "global.networkPolicy.nodeCidrs={10.128.0.0/20}"],
      { cidrs: [], podSelectors: [] },
    );
    expect(ok).toBe(true);
    const routingDoc = out
      .split(/^---\n# Source: [^\n]*\n/m)
      .find((doc) => doc.includes("name: my-app-routing-service"));
    expect(routingDoc).toBeDefined();
    expect(routingDoc).not.toContain("port: 8443");
    expect(routingDoc).not.toContain("from: null");
    expect(routingDoc).toContain("port: 8081");
  });

  it("helm itself refuses strict without nodeCidrs", () => {
    const { ok, out } = render(["global.networkPolicy.strict=true"]);
    expect(ok).toBe(false);
    expect(out).toMatch(/strict requires global\.networkPolicy\.nodeCidrs/);
  });
});

// ---------------------------------------------------------------------------
// N61 — quoted pool names, sanitized resource name.
// ---------------------------------------------------------------------------
describe("N61: pool names in NetworkPolicy labels, selectors, and the resource name", () => {
  it("quotes every interpolated pool name so a YAML-boolean name survives the apiserver decode", () => {
    const template = renderNetworkPolicies({ releaseName: "my-app", poolNames: ["on", "no"] });
    // Every `component:` line carrying a pool name is quoted; the routing tier's literal
    // `routing-service` is not a pool name and stays bare (it can never be a YAML scalar
    // ambiguity).
    const bare = template.match(/component: (on|off|no|yes|y|n|true|false|[0-9]+)\s*$/gm) ?? [];
    expect(bare).toHaveLength(0);
    expect(template).toContain('app.kubernetes.io/component: "on"');
    expect(template).toContain('app.kubernetes.io/component: "no"');
  });

  it("routes the policy name through sanitizeK8sName, like every other name in the chart", () => {
    // This was the ONE resource name built by bare concatenation. A 40-char release plus a
    // 40-char pool composes past the 63-char cap, which the API server rejects outright.
    const releaseName = "r".repeat(40);
    const poolName = "p".repeat(40);
    const template = renderNetworkPolicies({ releaseName, poolNames: [poolName] });
    const names = [...template.matchAll(/^  name: (\S+)$/gm)].map((m) => m[1]!);
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(63);
      expect(name).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
    }
    expect(names).toContain(sanitizeK8sName(`${releaseName}-${poolName}`));
  });

  it("rejects an unsafe pool name at the consumption point", () => {
    expect(() => renderNetworkPolicies({ releaseName: "my-app", poolNames: ["-bad"] })).toThrow(
      /Invalid pool name/,
    );
    expect(() =>
      renderNetworkPolicies({ releaseName: "my-app", poolNames: ['x"\n  y: z'] }),
    ).toThrow(/Invalid pool name/);
  });
});
