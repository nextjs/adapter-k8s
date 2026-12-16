// tests/next-runtime/image-optimizer-helpers.test.ts
//
// Next keeps moving the private image-optimizer helpers the adapter calls. One adapter build must
// serve every supported release, so the loader is pinned against each published layout (checked
// against the real 16.4.6 and 16.5.0 packages).
import { describe, it, expect } from "vitest";
import { loadImageOptimizerHelpers } from "../../src/next-runtime/image-optimizer.js";

const getSharp = () => "sharp";
const getHash = () => "hash";
const extractEtag = () => "etag";
const toOptions = (config: unknown) => ({ transformed: config });

function fakeRequire(modules: Record<string, Record<string, unknown>>) {
  return ((id: string) => {
    const mod = modules[id];
    if (!mod)
      throw Object.assign(new Error(`Cannot find module '${id}'`), { code: "MODULE_NOT_FOUND" });
    return mod;
  }) as unknown as NodeRequire;
}

const ROOT = "next/dist/server/image-optimizer";

describe("loadImageOptimizerHelpers", () => {
  it("<= 16.4.5: everything on the top-level module, whole config passed through", () => {
    const upstream = { getSharp, getHash, extractEtag };
    const helpers = loadImageOptimizerHelpers(fakeRequire({ [ROOT]: upstream }), upstream);
    expect(helpers.getSharp).toBe(getSharp);
    expect(helpers.getHash).toBe(getHash);
    expect(helpers.extractEtag).toBe(extractEtag);
    expect(helpers.transformOptions({ a: 1 } as any)).toEqual({ a: 1 });
  });

  it("16.4.6: getSharp in transform, hashing in extract-etag", () => {
    const upstream = {};
    const helpers = loadImageOptimizerHelpers(
      fakeRequire({
        [ROOT]: upstream,
        [`${ROOT}/transform`]: { getSharp },
        [`${ROOT}/extract-etag`]: { getHash, extractEtag },
      }),
      upstream,
    );
    expect(helpers.getSharp).toBe(getSharp);
    expect(helpers.getHash).toBe(getHash);
  });

  it("16.5.0: getSharp in sharp (transform no longer exports it), transform options", () => {
    const upstream = { getImageOptimizerTransformOptions: toOptions };
    const helpers = loadImageOptimizerHelpers(
      fakeRequire({
        [ROOT]: upstream,
        [`${ROOT}/sharp`]: { getSharp },
        [`${ROOT}/transform`]: {},
        [`${ROOT}/extract-etag`]: { getHash, extractEtag },
      }),
      upstream,
    );
    expect(helpers.getSharp).toBe(getSharp);
    expect(helpers.transformOptions({ a: 1 } as any)).toEqual({ transformed: { a: 1 } });
  });

  it("names every place it looked when a future release moves a helper again", () => {
    const upstream = {};
    expect(() =>
      loadImageOptimizerHelpers(
        fakeRequire({ [ROOT]: upstream, [`${ROOT}/extract-etag`]: { getHash, extractEtag } }),
        upstream,
      ),
    ).toThrow(/getSharp was not found .*image-optimizer\/sharp, .*image-optimizer\/transform/);
  });
});
