// Cloudflare Pages Function: same-origin proxy to the AstraEmail Worker admin API.
// Passes the Authorization header through; returns upstream status and body.
export async function onRequest({ request }) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ success: false, error: "Method not allowed" }), {
      status: 405,
      headers: { "content-type": "application/json", allow: "GET, HEAD" },
    });
  }
  const headers = new Headers();
  const auth = request.headers.get("authorization");
  if (auth) headers.set("authorization", auth);
  headers.set("accept", "application/json");
  const upstream = await fetch("https://api.astraemail.com/v1/admin/downloads" + new URL(request.url).search, {
    method: request.method,
    headers,
  });
  const out = new Headers();
  out.set("content-type", upstream.headers.get("content-type") || "application/json");
  out.set("cache-control", "no-store");
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
