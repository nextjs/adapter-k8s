import { NextResponse } from "next/server";
export async function proxy(request) {
  const id = request.headers.get("x-lab-id");
  if (id && /^[a-f0-9-]{36}$/.test(id)) {
    const tier = process.env.POOL_NAME ? "pool" : "edge";
    const event = await fetch(`http://counter:8090/${id}/${tier}`, {
      method: "POST",
      cache: "no-store",
      signal: AbortSignal.timeout(2000),
    });
    if (!event.ok) throw new Error("middleware counter failed");
  }
  const path = request.nextUrl.pathname === "/visit-secondary" ? "/secondary" : "/lab";
  const result = NextResponse.rewrite(new URL(path, request.url));
  result.headers.set("x-lab-revision", process.env.NEXT_BUILD_ID);
  result.headers.set("x-lab-proxy", "rewrite");
  result.headers.set("x-lab-tier", process.env.POOL_NAME ? "pool" : "edge");
  return result;
}
export const config = { matcher: ["/visit", "/visit-secondary"] };
