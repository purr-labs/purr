// The site worker fills in the current version from latest.json, and serves
// the asset unchanged whenever it cannot. Fake ASSETS and manifest fetch.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { handle, LLMS_VERSION_LINE, type Env, type Fetch } from "../site/inject.ts";

const SITE = join(process.cwd(), "site");

/** ASSETS serving the real site files, with fixed headers. */
const assets: Env = {
  ASSETS: {
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      const files: Record<string, [string, string]> = {
        "/": ["index.html", "text/html; charset=utf-8"],
        "/llms-full.txt": ["llms-full.txt", "text/markdown; charset=utf-8"],
        "/styles.css": ["styles.css", "text/css; charset=utf-8"],
      };
      const file = files[path];
      if (!file) return new Response("not found", { status: 404 });
      if (request.headers.get("if-none-match") === '"asset"') {
        return new Response(null, { status: 304, headers: { etag: '"asset"' } });
      }
      return new Response(readFileSync(join(SITE, file[0])), {
        headers: {
          "content-type": file[1],
          "cache-control": "public, max-age=0, must-revalidate",
          etag: '"asset"',
        },
      });
    },
  },
};

const manifest =
  (body: unknown, status = 200): Fetch =>
  async () =>
    new Response(JSON.stringify(body), { status });
const failing: Fetch = async () => {
  throw new Error("offline");
};

const get = (path: string, fetchFn: Fetch) =>
  handle(new Request(`https://purr-labs.com${path}`), assets, fetchFn);

const softwareApplication = (html: string): Record<string, unknown> | undefined => {
  const json = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1];
  const data: unknown = JSON.parse(json ?? "{}");
  const graph: unknown[] =
    typeof data === "object" && data !== null && "@graph" in data && Array.isArray(data["@graph"])
      ? data["@graph"]
      : [];
  const app = graph.find(
    (n) =>
      typeof n === "object" && n !== null && "@type" in n && n["@type"] === "SoftwareApplication",
  );
  return typeof app === "object" && app !== null
    ? Object.fromEntries(Object.entries(app))
    : undefined;
};

void test("the page gets the version in its badge and its JSON-LD", async () => {
  const res = await get("/", manifest({ version: "0.4.0" }));
  const html = await res.text();
  assert.match(html, /<span class="brand-version tabular" id="brand-version">v0\.4\.0<\/span>/);
  const app = softwareApplication(html);
  assert.equal(app?.softwareVersion, "0.4.0");
  assert.equal(app?.name, "purr");
  const keys = Object.keys(app ?? {});
  assert.equal(keys[keys.indexOf("operatingSystem") + 1], "softwareVersion");
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  assert.equal(res.headers.get("etag"), null);
});

void test("llms-full.txt gets a Version line", async () => {
  const text = await (await get("/llms-full.txt", manifest({ version: "0.4.0" }))).text();
  assert.match(
    text,
    /^Version: 0\.4\.0 \(the `version` field of https:\/\/purr-labs\.com\/latest\.json\)$/m,
  );
  assert.ok(!text.includes(LLMS_VERSION_LINE));
});

void test("without a usable version, every asset is served unchanged", async () => {
  const html = readFileSync(join(SITE, "index.html"), "utf8");
  const llms = readFileSync(join(SITE, "llms-full.txt"), "utf8");
  assert.ok(llms.includes(LLMS_VERSION_LINE), "llms-full.txt reads sensibly as it is");
  for (const fetchFn of [
    failing,
    manifest({ version: "0.4.0" }, 503),
    manifest({ version: "v0.4.0" }),
    manifest({ version: "0.4.0+build" }),
    manifest({ version: "1.2.3-.." }),
    manifest({ version: "1.2.3-rc.1" }),
    manifest({ version: "01.2.3" }),
    manifest({ version: "1.2" }),
    manifest({ version: '0.4.0"><script>' }),
    manifest({ notes: "no version" }),
  ]) {
    const page = await get("/", fetchFn);
    assert.equal(page.status, 200);
    assert.equal(await page.text(), html);
    assert.equal(page.headers.get("etag"), '"asset"');
    assert.equal(await (await get("/llms-full.txt", fetchFn)).text(), llms);
  }
});

void test("other assets pass through without reading the manifest", async () => {
  let reads = 0;
  const counting: Fetch = async () => {
    reads++;
    return new Response(JSON.stringify({ version: "0.4.0" }));
  };
  const css = await get("/styles.css", counting);
  assert.equal(await css.text(), readFileSync(join(SITE, "styles.css"), "utf8"));
  assert.equal(css.headers.get("etag"), '"asset"');
  assert.equal(reads, 0);
});

void test("/latest.json is the manifest, read through the same edge-cached fetch", async () => {
  const seen: Array<Parameters<Fetch>[1]> = [];
  const fetchFn: Fetch = async (_url, init) => {
    seen.push(init);
    return new Response('{"version":"0.4.0"}');
  };
  const res = await get("/latest.json", fetchFn);
  assert.equal(await res.text(), '{"version":"0.4.0"}');
  await get("/", fetchFn);
  assert.deepEqual(
    seen.map((init) => init.cf),
    [{ cacheTtl: 60 }, { cacheTtl: 60 }],
  );
});

void test("a client's ETag from an unversioned page never earns a 304 for the versioned one", async () => {
  const res = await handle(
    new Request("https://purr-labs.com/", { headers: { "if-none-match": '"asset"' } }),
    assets,
    manifest({ version: "0.4.0" }),
  );
  assert.equal(res.status, 200);
  assert.match(await res.text(), /v0\.4\.0/);
});

/** A response's headers, sorted, to compare two responses. */
const sortedHeaders = (res: Response): Array<[string, string]> =>
  [...res.headers].toSorted(([a], [b]) => a.localeCompare(b));

void test("HEAD has GET's headers, with and without the version", async () => {
  for (const fetchFn of [manifest({ version: "0.4.0" }), failing]) {
    for (const path of ["/", "/llms-full.txt"]) {
      const url = `https://purr-labs.com${path}`;
      const got = await handle(new Request(url), assets, fetchFn);
      const head = await handle(new Request(url, { method: "HEAD" }), assets, fetchFn);
      assert.equal(head.status, got.status);
      assert.deepEqual(sortedHeaders(head), sortedHeaders(got));
      assert.equal(await head.text(), "");
    }
  }
});

void test("/latest.json answers 502 when the manifest cannot be fetched", async () => {
  assert.equal((await get("/latest.json", failing)).status, 502);
  assert.equal((await get("/latest.json", manifest({}, 404))).status, 502);
});
