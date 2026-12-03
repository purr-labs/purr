// The site is static assets, except /latest.json: the release manifest read
// from the release bucket and served from this origin, so the page can read
// the current version without the bucket allowing cross-origin reads.
// `run_worker_first` in wrangler.jsonc sends only that path here.

const MANIFEST = "https://releases.purr-labs.com/latest.json";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/latest.json") return env.ASSETS.fetch(request);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    // Workers have no redirect: "error"; a redirect is answered as a failure.
    const upstream = await fetch(MANIFEST, { redirect: "manual" });
    const ok = upstream.status === 200;
    return new Response(ok && request.method === "GET" ? upstream.body : null, {
      status: ok ? 200 : 502,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
};
