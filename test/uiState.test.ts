// The durable UI-state store and its three routes (src/uiState.ts,
// `GET /api/ui-state`, `PUT /api/ui-state/global`,
// `PUT /api/ui-state/pr/:owner/:repo/:number`).
//
// What matters here, in order of how badly getting it wrong would hurt:
//
//  - MERGE SEMANTICS. The PUTs are shallow patches, and clients only ever send
//    the keys that changed, so a patch must never drop a sibling key. Unknown
//    top-level keys pass through untouched — that is the extension point that
//    lets the web schema grow with no server change.
//  - ATOMICITY. The client flushes on `pagehide`, so a relaunch racing a
//    shutdown write is routine; a torn file would cost exactly the state this
//    store exists to keep.
//  - CAPS. The values are opaque, so size is the only thing bounding them.
//  - NO SESSION. Persisting where the user is must be instant and must work
//    offline, so these routes must never open a PR session — which would shell
//    out to gh and git. A default-deny fake `gh` proves it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { chmodSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { TestContext } from "node:test";

import { startServer } from "../src/server.ts";
import * as uiState from "../src/uiState.ts";

/** A throwaway `PURR_STATE_DIR`, restored after the test. */
const useTempStateDir = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), "purr-ui-state-"));
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
  });
  return dir;
};

/**
 * A `gh` that DENIES everything: any invocation records itself and fails. The
 * ui-state routes must not shell out to gh at all, and a fake that answered
 * happily could hide a session build behind a passing assertion.
 */
const denyGh = (t: TestContext): { calls: () => string[][] } => {
  const dir = mkdtempSync(join(tmpdir(), "purr-deny-gh-"));
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync(
  path.join(${JSON.stringify(dir)}, "call-" + process.pid + ".json"),
  JSON.stringify(process.argv.slice(2)),
);
process.stderr.write("gh: denied by test");
process.exit(1);
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${previousPath ?? ""}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  return {
    calls: () =>
      readdirSync(dir)
        .filter((name) => name.startsWith("call-"))
        // oxlint-disable-next-line no-unsafe-type-assertion -- the fake itself wrote this JSON
        .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as string[]),
  };
};

/** Starts a sessionless server (no PR pre-opened, browser-open disabled) on a random port. */
const startTestServer = async (t: TestContext): Promise<string> => {
  const server = await startServer({ initial: null, port: 0, open: false });
  t.after(() => server.close());
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return `http://127.0.0.1:${address.port}`;
};

const putJson = (
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> =>
  fetch(`${base}${path}`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

/** The `error` field of a rejection body, as a string. */
const errorOf = async (response: Response): Promise<string> => {
  const payload: unknown = await response.json();
  return typeof payload === "object" && payload !== null && "error" in payload
    ? String(payload.error)
    : "";
};

const getState = async (base: string): Promise<uiState.UiStateBuckets> => {
  const response = await fetch(`${base}/api/ui-state`);
  assert.equal(response.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- asserted field by field by callers
  return (await response.json()) as uiState.UiStateBuckets;
};

/* ------------------------------------------------------------------ routes */

void test("GET /api/ui-state on a fresh state dir returns two empty buckets", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  assert.deepEqual(await getState(base), { global: {}, prs: {} });
});

void test("PUT global shallow-merges: a patch never drops the keys it doesn't name", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);

  assert.equal(
    (await putJson(base, "/api/ui-state/global", { view: "split", wrap: false })).status,
    200,
  );
  assert.equal((await putJson(base, "/api/ui-state/global", { wrap: true })).status, 200);

  const { global } = await getState(base);
  assert.deepEqual(global, { view: "split", wrap: true });
});

void test("PUT global returns the MERGED bucket, not just the patch", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  await putJson(base, "/api/ui-state/global", { view: "split" });
  const response = await putJson(base, "/api/ui-state/global", { wrap: false });
  assert.deepEqual(await response.json(), { global: { view: "split", wrap: false } });
});

void test("unknown top-level keys pass through untouched — the schema can grow with no server change", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);

  // Exactly the shape the two parallel workstreams need: a remembered location
  // per (PR x scope), and `lastSeen` watermarks. Neither is known here.
  const rememberedLocations = { head: { path: "src/a.ts", dir: null }, c1oid: { path: "b.ts" } };
  assert.equal(
    (await putJson(base, "/api/ui-state/pr/octo/purr/7", { rememberedLocations })).status,
    200,
  );
  assert.equal(
    (await putJson(base, "/api/ui-state/pr/octo/purr/7", { lastSeen: 1_700_000_000_000 })).status,
    200,
  );

  const { prs } = await getState(base);
  assert.deepEqual(prs["octo/purr#7"], { rememberedLocations, lastSeen: 1_700_000_000_000 });
});

void test("PUT pr keys buckets by canonical lowercase ref, so case-variant URLs share one bucket", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);

  await putJson(base, "/api/ui-state/pr/Octo/Purr/7", { scope: "head" });
  await putJson(base, "/api/ui-state/pr/octo/purr/7", { path: "src/a.ts" });

  const { prs } = await getState(base);
  assert.deepEqual(Object.keys(prs), ["octo/purr#7"]);
  assert.deepEqual(prs["octo/purr#7"], { scope: "head", path: "src/a.ts" });
});

void test("the per-PR PUT never opens a session — gh is never invoked", async (t) => {
  useTempStateDir(t);
  const gh = denyGh(t);
  const base = await startTestServer(t);

  const response = await putJson(base, "/api/ui-state/pr/octo/purr/7", { scope: "head" });
  assert.equal(response.status, 200);
  assert.deepEqual(
    gh.calls(),
    [],
    "persisting UI state must work offline and instantly: no gh, no git, no session",
  );
});

void test("the server's own bookkeeping stays out of the API payload", async (t) => {
  const dir = useTempStateDir(t);
  const base = await startTestServer(t);
  await putJson(base, "/api/ui-state/pr/octo/purr/7", { scope: "head" });

  // `touched` (the eviction clock) is in the FILE...
  const stored: unknown = JSON.parse(readFileSync(join(dir, "ui-state.json"), "utf8"));
  assert.ok(
    typeof stored === "object" && stored !== null && "touched" in stored,
    "the file records when each PR bucket was last written",
  );
  // ...but never in the bucket the client sees, so every key in a per-PR bucket
  // belongs to the client's own schema.
  const { prs } = await getState(base);
  assert.deepEqual(Object.keys(prs["octo/purr#7"] ?? {}), ["scope"]);
});

void test("state survives a server restart — the point of the whole store", async (t) => {
  useTempStateDir(t);
  const first = await startTestServer(t);
  await putJson(first, "/api/ui-state/global", { view: "split", tabs: [{ owner: "o" }] });
  await putJson(first, "/api/ui-state/pr/octo/purr/7", { path: "src/a.ts" });

  // A second server on a DIFFERENT port — the relaunch that loses localStorage.
  const second = await startTestServer(t);
  assert.notEqual(first, second);
  const state = await getState(second);
  assert.deepEqual(state.global, { view: "split", tabs: [{ owner: "o" }] });
  assert.deepEqual(state.prs["octo/purr#7"], { path: "src/a.ts" });
});

/* --------------------------------------------------------------- validation */

void test("PUT global rejects a non-object body with 400", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  for (const body of [[1, 2, 3], "nope", 42, null]) {
    const response = await putJson(base, "/api/ui-state/global", body);
    assert.equal(response.status, 400, `body ${JSON.stringify(body)} must be a 400`);
    assert.deepEqual(await response.json(), { error: "ui-state patch must be a JSON object" });
  }
});

void test("PUT rejects a key that isn't a plain identifier", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  for (const key of ["__proto__", "a.b", "with space", "9lives", "", "_private"]) {
    const response = await putJson(base, "/api/ui-state/global", { [key]: 1 });
    assert.equal(response.status, 400, `key ${JSON.stringify(key)} must be a 400`);
  }
  // ...and the rejected patch left nothing behind.
  assert.deepEqual((await getState(base)).global, {});
});

void test("PUT rejects an oversized single value, and the whole patch with it", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  const huge = "x".repeat(uiState.MAX_VALUE_BYTES + 1);
  const response = await putJson(base, "/api/ui-state/global", { view: "split", layout: huge });
  assert.equal(response.status, 400);
  assert.match(await errorOf(response), /^ui-state value for layout is too large/);
  assert.deepEqual(
    (await getState(base)).global,
    {},
    "a rejected patch is applied atomically: not at all",
  );
});

void test("PUT rejects a patch with too many keys", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  const patch = Object.fromEntries(
    Array.from({ length: uiState.MAX_PATCH_KEYS + 1 }, (_value, index) => [`key${index}`, index]),
  );
  const response = await putJson(base, "/api/ui-state/global", patch);
  assert.equal(response.status, 400);
  assert.match(await errorOf(response), /too many keys/);
});

void test("PUT rejects a patch whose total size blows the body cap", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  // Each value is individually legal; together they are not.
  const chunk = "x".repeat(uiState.MAX_VALUE_BYTES - 16);
  const patch = Object.fromEntries(
    Array.from({ length: 4 }, (_value, index) => [`key${index}`, chunk]),
  );
  const response = await putJson(base, "/api/ui-state/global", patch);
  assert.equal(response.status, 400);
  assert.match(await errorOf(response), /patch is too large/);
});

void test("a bucket cannot grow past its key cap across many small patches", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  let rejected = 0;
  for (let index = 0; index <= uiState.MAX_BUCKET_KEYS; index++) {
    const response = await putJson(base, "/api/ui-state/global", { [`key${index}`]: index });
    if (response.status === 400) {
      assert.match(await errorOf(response), /global ui-state has too many keys/);
      rejected++;
    }
  }
  assert.equal(rejected, 1, "exactly the patch that would exceed the cap is refused");
  assert.equal(Object.keys((await getState(base)).global).length, uiState.MAX_BUCKET_KEYS);
});

void test("PUT pr rejects a repo segment that isn't a valid name", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  // A leading dash is the one invalid form that survives URL normalisation and
  // still matches the route's own path pattern, so it is what actually reaches
  // `isValidRepoSegment` (`..` is collapsed away by the URL parser long before).
  const response = await putJson(base, "/api/ui-state/pr/-evil/purr/7", { scope: "head" });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "invalid repo: -evil/purr" });
  assert.deepEqual((await getState(base)).prs, {});
});

void test("a cross-origin request is rejected like every other route", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  const response = await putJson(
    base,
    "/api/ui-state/global",
    { view: "split" },
    { origin: "https://evil.example" },
  );
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "cross-origin request rejected" });
  assert.deepEqual((await getState(base)).global, {}, "the rejected write never happened");

  // A matching Origin is fine — that IS the app's own fetch.
  const host = new URL(base).host;
  const allowed = await putJson(
    base,
    "/api/ui-state/global",
    { view: "split" },
    { origin: `http://${host}` },
  );
  assert.equal(allowed.status, 200);
});

/* -------------------------------------------------------------- atomic write */

void test("save leaves no temp file behind, and the file is always complete JSON", async (t) => {
  const dir = useTempStateDir(t);
  const base = await startTestServer(t);
  for (let index = 0; index < 20; index++) {
    await putJson(base, "/api/ui-state/global", { [`key${index}`]: index });
  }
  const files = readdirSync(dir);
  assert.deepEqual(files, ["ui-state.json"], "temp files are renamed, never left in the state dir");
  // Complete and parseable — a torn write would fail here.
  const parsed: unknown = JSON.parse(readFileSync(join(dir, "ui-state.json"), "utf8"));
  assert.ok(typeof parsed === "object" && parsed !== null && "global" in parsed);
});

void test("a torn/foreign file in place of the store degrades to empty rather than 500ing", async (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ui-state.json"), '{"global":{"view":"spl');
  const base = await startTestServer(t);

  assert.deepEqual(await getState(base), { global: {}, prs: {} });
  // ...and the next write repairs it.
  assert.equal((await putJson(base, "/api/ui-state/global", { view: "split" })).status, 200);
  assert.deepEqual((await getState(base)).global, { view: "split" });
});

void test("a well-formed file with garbage buckets keeps only what is shaped right", async (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "ui-state.json"),
    JSON.stringify({ global: [1, 2], prs: { "o/r#1": "nope", "o/r#2": { scope: "head" } } }),
  );
  const base = await startTestServer(t);
  assert.deepEqual(await getState(base), { global: {}, prs: { "o/r#2": { scope: "head" } } });
});

/* ------------------------------------------------------------ model: eviction */

void test("the least-recently-written PR buckets are evicted past the cap", (t) => {
  useTempStateDir(t);
  const state = uiState.load();
  for (let index = 0; index < uiState.MAX_PR_ENTRIES + 5; index++) {
    const result = uiState.patchPr(state, `o/r#${index}`, { scope: "head" });
    assert.ok(result.ok);
    // `touched` is a millisecond clock; force a distinct, increasing order.
    state.touched[`o/r#${index}`] = 1000 + index;
  }
  // One more write, to run the eviction with the forced ordering in place.
  assert.ok(uiState.patchPr(state, "o/r#fresh", { scope: "head" }).ok);

  const keys = Object.keys(state.prs);
  assert.equal(keys.length, uiState.MAX_PR_ENTRIES);
  assert.ok(keys.includes("o/r#fresh"), "the newest write survives");
  assert.ok(!keys.includes("o/r#0"), "the oldest write is gone");
  assert.deepEqual(
    Object.keys(state.touched).toSorted(),
    keys.toSorted(),
    "the eviction clock never outlives the buckets it clocks",
  );
});

void test("validatePatch narrows the body, so the route needs no type assertion", () => {
  const checked = uiState.validatePatch({ view: "split" });
  assert.ok(checked.ok);
  assert.equal(checked.patch.view, "split");
  assert.equal(uiState.validatePatch([]).ok, false);
});

void test("null is a storable value, not a delete sentinel", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  // `activeTab: null` means "on the landing" — it has to round-trip as null,
  // not vanish, or a relaunch would reopen the tab the user had left.
  await putJson(base, "/api/ui-state/global", { activeTab: "o/r#1" });
  await putJson(base, "/api/ui-state/global", { activeTab: null });
  assert.deepEqual((await getState(base)).global, { activeTab: null });
});
