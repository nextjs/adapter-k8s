import { unstable_cache, revalidateTag } from "next/cache";
import { randomUUID } from "node:crypto";

export const dynamic = "force-dynamic";

async function record(method, hold = false) {
  const response = await fetch(hold ? "http://counter:8090/hold" : "http://counter:8090/product", {
    method,
    cache: "no-store",
    signal: AbortSignal.timeout(hold ? 15000 : 3000),
  });
  if (!response.ok) throw new Error("lab product store unavailable");
  return Number(await response.text());
}

// An unchanged nonce proves a read came from the cache even when the record did not change.
const product = unstable_cache(
  async (hold) => ({ revision: await record("GET", hold), nonce: randomUUID() }),
  ["lab-product"],
  { tags: ["product"], revalidate: false },
);

export async function GET(request) {
  return Response.json({
    build: process.env.NEXT_BUILD_ID,
    ...(await product(new URL(request.url).searchParams.has("held"))),
  });
}

export async function POST() {
  const revision = await record("POST");
  revalidateTag("product", { expire: 0 });
  return Response.json({ build: process.env.NEXT_BUILD_ID, revision });
}
