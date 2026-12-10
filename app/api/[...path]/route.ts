import type { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const requestHeaders = ["accept", "content-type", "cookie", "origin", "referer", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest"];
const responseHeaders = [
  "content-type", "content-disposition", "content-security-policy", "x-content-type-options", "cross-origin-resource-policy",
  "retry-after", "ratelimit", "ratelimit-policy",
];

async function proxy(request: NextRequest) {
  const endpoint = new URL(`http://127.0.0.1:${process.env.EXPRESS_PORT ?? 4000}`);
  endpoint.pathname = request.nextUrl.pathname;
  endpoint.search = request.nextUrl.search;
  const headers = new Headers();
  for (const name of requestHeaders) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  const options: RequestInit & { duplex: "half" } = {
    method: request.method,
    headers,
    body: request.body,
    duplex: "half",
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]),
  };
  let upstream: Response;
  try {
    upstream = await fetch(endpoint, options);
  } catch {
    return Response.json({ code: "API_UNAVAILABLE" }, {
      status: 503,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  const outgoing = new Headers({ "Cache-Control": "private, no-store" });
  for (const name of responseHeaders) {
    const value = upstream.headers.get(name);
    if (value !== null) outgoing.set(name, value);
  }
  for (const cookie of upstream.headers.getSetCookie()) outgoing.append("Set-Cookie", cookie);
  return new Response(upstream.body, { status: upstream.status, headers: outgoing });
}

export { proxy as GET, proxy as HEAD, proxy as POST, proxy as DELETE, proxy as OPTIONS };
