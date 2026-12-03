// The site worker's logic (site/worker.ts): the current version from
// latest.json, filled into the page and llms-full.txt. In its own module
// because a Worker's main module may export only handlers.

// A relative import, not the workspace name: the site deploys with wrangler
// from site/ without installing dependencies (.github/workflows/site.yml).
import { isReleaseVersion } from "../packages/constants/src/index.ts";

const MANIFEST = "https://releases.purr-labs.com/latest.json";

/** Seconds the edge keeps the manifest: a page shows a new release at most this late. */
const MANIFEST_TTL = 60;

/** The line in llms-full.txt that carries the version; it reads correctly unchanged. */
export const LLMS_VERSION_LINE =
  "Version: the `version` field of https://purr-labs.com/latest.json";

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

/** `fetch`, with Cloudflare's `cf` options; injected by the tests. */
export type Fetch = (
  url: string,
  init: RequestInit & { cf?: { cacheTtl: number } },
) => Promise<Response>;

/** The manifest, cached at the edge for MANIFEST_TTL. */
const fetchManifest = (fetchFn: Fetch): Promise<Response> =>
  // Workers have no redirect: "error"; a redirect is answered as a failure.
  fetchFn(MANIFEST, {
    redirect: "manual",
    cf: { cacheTtl: MANIFEST_TTL },
  });

/** The current release version, or null when it cannot be told. */
const currentVersion = async (fetchFn: Fetch): Promise<string | null> => {
  try {
    const res = await fetchManifest(fetchFn);
    if (res.status !== 200) return null;
    const manifest: unknown = await res.json();
    const version =
      typeof manifest === "object" && manifest !== null && "version" in manifest
        ? manifest.version
        : null;
    return typeof version === "string" && isReleaseVersion(version) ? version : null;
  } catch {
    return null;
  }
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The JSON-LD with `softwareVersion` set on its SoftwareApplication, or `text` unchanged. */
const withSoftwareVersion = (text: string, version: string): string => {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isRecord(data) || !Array.isArray(data["@graph"])) return text;
  const graph: unknown[] = data["@graph"];
  const index = graph.findIndex(
    (node) => isRecord(node) && node["@type"] === "SoftwareApplication",
  );
  const node = graph[index];
  if (!isRecord(node)) return text;
  const entries = Object.entries(node).filter(([key]) => key !== "softwareVersion");
  const after = entries.findIndex(([key]) => key === "operatingSystem");
  entries.splice(after === -1 ? entries.length : after + 1, 0, ["softwareVersion", version]);
  graph[index] = Object.fromEntries(entries);
  return `\n${JSON.stringify(data, null, 2)}\n`;
};

/** A changed body: the asset's headers, minus the ones that described the old bytes. */
const replaced = (body: BodyInit | null, asset: Response): Response => {
  const res = new Response(body, asset);
  res.headers.delete("etag");
  res.headers.delete("content-length");
  return res;
};

const htmlWithVersion = (asset: Response, version: string): Response => {
  let jsonLd = "";
  const out = new HTMLRewriter()
    .on("#brand-version", {
      element(el) {
        el.setInnerContent(`v${version}`);
        el.removeAttribute("hidden");
      },
    })
    .on('script[type="application/ld+json"]', {
      text(chunk) {
        jsonLd += chunk.text;
        if (!chunk.lastInTextNode) {
          chunk.remove();
          return;
        }
        chunk.replace(withSoftwareVersion(jsonLd, version), { html: true });
        jsonLd = "";
      },
    })
    .transform(asset);
  return replaced(out.body, out);
};

const llmsWithVersion = async (asset: Response, version: string): Promise<Response> => {
  const text = await asset.text();
  return replaced(
    text.replace(
      LLMS_VERSION_LINE,
      `Version: ${version} (the \`version\` field of https://purr-labs.com/latest.json)`,
    ),
    asset,
  );
};

/** What GET serves for `/` or `/llms-full.txt`: the current version when it can be told. */
const withVersion = async (url: string, env: Env, fetchFn: Fetch): Promise<Response> => {
  // Unconditional, so a client's ETag for one version never earns a 304 for another.
  const asset = await env.ASSETS.fetch(new Request(url));
  if (asset.status !== 200) return asset;
  const version = await currentVersion(fetchFn);
  if (version === null) return asset;
  return new URL(url).pathname === "/llms-full.txt"
    ? llmsWithVersion(asset, version)
    : htmlWithVersion(asset, version);
};

/** GET's response; HEAD's is the same, headers included, without the body. */
const assetWithVersion = async (request: Request, env: Env, fetchFn: Fetch): Promise<Response> => {
  if (request.method !== "GET" && request.method !== "HEAD") return env.ASSETS.fetch(request);
  const res = await withVersion(request.url, env, fetchFn);
  return request.method === "HEAD" ? new Response(null, res) : res;
};

const manifestResponse = async (request: Request, fetchFn: Fetch): Promise<Response> => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const upstream = await fetchManifest(fetchFn).catch(() => null);
  const ok = upstream?.status === 200;
  return new Response(ok && request.method === "GET" ? upstream.body : null, {
    status: ok ? 200 : 502,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
};

export const handle = (request: Request, env: Env, fetchFn: Fetch): Promise<Response> => {
  const path = new URL(request.url).pathname;
  if (path === "/latest.json") return manifestResponse(request, fetchFn);
  if (path === "/" || path === "/llms-full.txt") return assetWithVersion(request, env, fetchFn);
  return env.ASSETS.fetch(request);
};
