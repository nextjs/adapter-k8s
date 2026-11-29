import { describe, expect, it } from "vitest";
import {
  parseDispatchExternalRewrite,
  parseDispatchInvocationQuery,
  parseDispatchRouteMatches,
} from "../../src/pool-server/dispatch-metadata.js";

describe("authenticated external rewrite metadata", () => {
  it("accepts only absolute HTTP(S) targets", () => {
    expect(parseDispatchExternalRewrite("https://example.com/api?q=1")).toMatchObject({
      ok: true,
      value: new URL("https://example.com/api?q=1"),
    });
    for (const invalid of ["/relative", "file:///etc/passwd", "https://user:pass@example.com/"]) {
      expect(parseDispatchExternalRewrite(invalid)).toEqual({ ok: false });
    }
  });

  it("uses null-prototype dictionaries for routeMatches and invocationQuery", () => {
    const matches = parseDispatchRouteMatches('{"__proto__":"1","toString":"2","slug":"a"}');
    expect(matches.ok).toBe(true);
    if (matches.ok) {
      expect(Object.getPrototypeOf(matches.value)).toBeNull();
      expect(matches.value!["__proto__"]).toBe("1");
      expect(matches.value!.toString).toBe("2");
      expect(matches.value!.slug).toBe("a");
    }

    const query = parseDispatchInvocationQuery('{"__proto__":"1","constructor":["a","b"]}');
    expect(query.ok).toBe(true);
    if (query.ok) {
      expect(Object.getPrototypeOf(query.value)).toBeNull();
      expect(query.value!["__proto__"]).toBe("1");
      expect(query.value!.constructor).toEqual(["a", "b"]);
    }
  });
});
