// The durable UI-state store and its three routes (src/uiState.ts,
// `GET /api/ui-state`, `PUT /api/ui-state/global`,
// `PUT /api/ui-state/pr/<locator>`).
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
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { writeStateFile } from "./helpers/stateFile.ts";

import { prApiPath } from "@purr/api-types";

import { startServer } from "../src/server.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { scopesOf } from "./helpers/wireKeys.ts";
import { isSubjectMissingError } from "../src/errorAnswers.ts";
import { GitHubApiError, SubjectNotFoundError } from "../src/githubErrors.ts";
import { setGitLauncherForTests, GitError } from "../src/git.ts";
import * as store from "../src/state.ts";
import * as uiState from "../src/uiState.ts";

/** The fixture PRs' locators, as the server builds them. */
const L7 = "github:github.com:octo/purr#7";
const SMOKE = (number: number): string => `github:github.com:octo/smoke#${number}`;

/** The per-PR ui-state route for `locator` (one encoded segment). */
const uiPr = (locator: string): string => `/api/ui-state/pr/${encodeURIComponent(locator)}`;

/** A PR route on `base`, named by locator. */
const prRoute = (base: string, locator: string, tail: string): string =>
  `${base}${prApiPath({ locator })}/${tail}`;

/** A throwaway `PURR_STATE_DIR`, restored after the test. */
const useTempStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-ui-state-");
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
const denyGh = (t: TestContext): FakeGitHub => fakeGitHub(t, { defaultDeny: true });

/** Starts a sessionless server (no PR pre-opened, browser-open disabled) on a random port. */
const startTestServer = async (
  t: TestContext,
  opts?: { shell?: "desktop"; gh?: FakeGitHub } | "desktop",
): Promise<string> => {
  const shell = typeof opts === "string" ? opts : opts?.shell;
  const gh = typeof opts === "object" && opts?.gh ? opts.gh : fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    shell,
    github: gh.github,
    connectivity: gh.connectivity,
  });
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

/** The `rejected` map of a write outcome, or `{}` when everything was stored. */
const rejectionsOf = async (response: Response): Promise<Record<string, string>> => {
  const payload: unknown = await response.json();
  if (typeof payload !== "object" || payload === null || !("rejected" in payload)) return {};
  const { rejected } = payload;
  if (typeof rejected !== "object" || rejected === null) return {};
  const out: Record<string, string> = {};
  for (const [key, reason] of Object.entries(rejected)) out[key] = String(reason);
  return out;
};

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

void test("GET /api/ui-state on a fresh state dir returns empty buckets", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  assert.deepEqual(await getState(base), { global: {}, prs: {}, session: {} });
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
  assert.equal((await putJson(base, uiPr(L7), { rememberedLocations })).status, 200);
  assert.equal((await putJson(base, uiPr(L7), { lastSeen: 1_700_000_000_000 })).status, 200);

  const { prs } = await getState(base);
  assert.deepEqual(prs[L7], { rememberedLocations, lastSeen: 1_700_000_000_000 });
});

void test("PUT pr keys buckets by locator, so two writes to one PR share one bucket", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);

  await putJson(base, uiPr(L7), { scope: "head" });
  await putJson(base, uiPr(L7), { path: "src/a.ts" });

  const { prs } = await getState(base);
  assert.deepEqual(Object.keys(prs), [L7]);
  assert.deepEqual(prs[L7], { scope: "head", path: "src/a.ts" });
});

void test("the per-PR PUT never opens a session — gh is never invoked", async (t) => {
  useTempStateDir(t);
  const gh = denyGh(t);
  const base = await startTestServer(t, { gh });

  const response = await putJson(base, uiPr(L7), { scope: "head" });
  assert.equal(response.status, 200);
  assert.deepEqual(
    gh.requests(),
    [],
    "persisting UI state must work offline and instantly: no gh, no git, no session",
  );
});

/**
 * The tab-identity layer's own persistence shape (design §4.1): a 50-entry
 * `tabIdentities` map rides ALONGSIDE `tabs` in the one session bucket, so a
 * whole strip's worth of snapshots is ONE PUT — and, like every other UI-state
 * write, it must reach disk with no `gh` call and no session anywhere near it.
 * 50 × ~350 bytes ≈ 17KB against the 128KB per-value cap, so nothing is
 * `rejected`.
 */
void test("a 50-entry tabIdentities map is stored whole, in one PUT, with no gh call", async (t) => {
  useTempStateDir(t);
  const gh = denyGh(t);
  const base = await startTestServer(t, { gh });

  const tabs = Array.from({ length: 50 }, (_, i) => ({
    owner: "octo",
    repo: "purr",
    number: i + 1,
  }));
  const tabIdentities = Object.fromEntries(
    tabs.map((tab) => [
      `${tab.owner}/${tab.repo}#${tab.number}`,
      {
        title: `A pull request with a reasonably long title, number ${tab.number}`,
        author: "octocat",
        authorIsBot: false,
        state: "OPEN",
        isDraft: false,
        headRefName: `feature/branch-${tab.number}`,
        baseRefName: "main",
        updatedAt: "2026-09-02T10:00:00Z",
        asOf: "2026-09-02T12:00:00Z",
      },
    ]),
  );

  const response = await putJson(base, "/api/ui-state/session", {
    tabs,
    activeTab: "octo/purr#1",
    tabIdentities,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await rejectionsOf(response), {});
  const stored = (await getState(base)).session.tabIdentities;
  assert.deepEqual(stored, tabIdentities, "the whole map survives the round trip, unchanged");
  assert.deepEqual(
    gh.requests(),
    [],
    "persisting identity snapshots must never open a session — no gh, ever",
  );
});

void test("the server's own bookkeeping stays out of the API payload", async (t) => {
  const dir = useTempStateDir(t);
  const base = await startTestServer(t);
  await putJson(base, uiPr(L7), { scope: "head" });

  // `touched` (the eviction clock) is in the FILE...
  const stored: unknown = JSON.parse(readFileSync(join(dir, "ui", "ui-state.v2.json"), "utf8"));
  assert.ok(
    typeof stored === "object" && stored !== null && "touched" in stored,
    "the file records when each PR bucket was last written",
  );
  // ...but never in the bucket the client sees, so every key in a per-PR bucket
  // belongs to the client's own schema.
  const { prs } = await getState(base);
  assert.deepEqual(Object.keys(prs[L7] ?? {}), ["scope"]);
});

void test("state survives a server restart — the point of the whole store", async (t) => {
  useTempStateDir(t);
  const first = await startTestServer(t);
  await putJson(first, "/api/ui-state/global", { view: "split" });
  await putJson(first, "/api/ui-state/session", { activeTab: "octo/purr#7" });
  await putJson(first, uiPr(L7), { path: "src/a.ts" });

  // A second server on a DIFFERENT port — the relaunch that loses localStorage.
  const second = await startTestServer(t);
  assert.notEqual(first, second);
  const state = await getState(second);
  assert.deepEqual(state.global, { view: "split" });
  assert.deepEqual(state.session, { activeTab: "octo/purr#7" });
  assert.deepEqual(state.prs[L7], { path: "src/a.ts" });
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

void test("PUT refuses a key that isn't a plain identifier, and stores nothing for it", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  for (const key of ["__proto__", "a.b", "with space", "9lives", "", "_private"]) {
    const response = await putJson(base, "/api/ui-state/global", { [key]: 1 });
    // 200: the request was understood. The key is named in `rejected`, not stored.
    assert.equal(response.status, 200, `key ${JSON.stringify(key)} must not 400`);
    const outcome = await rejectionsOf(response);
    assert.ok(outcome[key], `key ${JSON.stringify(key)} must be reported as rejected`);
  }
  assert.deepEqual((await getState(base)).global, {}, "and none of them were stored");
});

/**
 * THE REPRO for "one bad key destroys its siblings": the client coalesces a
 * debounce window into ONE patch, so an oversized `layout` used to take the
 * `path` beside it down with it — the user's file position lost, silently.
 */
void test("an oversized value is refused WITHOUT taking its siblings down", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  const huge = "x".repeat(uiState.MAX_VALUE_BYTES + 1);

  const response = await putJson(base, uiPr(L7), {
    path: "src/a.ts",
    scope: "c1oid",
    layout: huge,
  });
  assert.equal(response.status, 200);

  // The good keys are stored...
  assert.deepEqual((await getState(base)).prs[L7], {
    path: "src/a.ts",
    scope: "c1oid",
  });
  // ...and the bad one is reported, so the client can say so instead of retrying
  // it forever.
  const rejected = await rejectionsOf(response);
  assert.deepEqual(Object.keys(rejected), ["layout"]);
  assert.match(rejected.layout!, /^ui-state value for layout is too large/);
});

void test("a value that would blow the BUCKET cap is dropped, largest first, siblings kept", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  // Fill most of the bucket, then send a patch whose big key cannot fit but
  // whose small one can.
  const chunk = "x".repeat(uiState.MAX_VALUE_BYTES - 1024);
  // Four ~127KB values sit just under the 512KB bucket cap; a fifth cannot fit.
  for (let index = 0; index < 4; index++) {
    assert.equal(
      (await putJson(base, "/api/ui-state/global", { [`big${index}`]: chunk })).status,
      200,
    );
  }
  const response = await putJson(base, "/api/ui-state/global", { view: "split", big9: chunk });
  assert.equal(response.status, 200);
  const stored = (await getState(base)).global;
  assert.equal(stored.view, "split", "the small sibling survives");
  assert.ok(!("big9" in stored), "the key that did not fit is dropped");
  assert.ok((await rejectionsOf(response)).big9, "and reported");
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

void test("PUT rejects a patch whose total size blows MAX_PATCH_BYTES", async (t) => {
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
  let refused = 0;
  for (let index = 0; index <= uiState.MAX_BUCKET_KEYS; index++) {
    const response = await putJson(base, "/api/ui-state/global", { [`key${index}`]: index });
    assert.equal(response.status, 200);
    const rejected = await rejectionsOf(response);
    if (Object.keys(rejected).length > 0) {
      assert.match(Object.values(rejected)[0]!, /global ui-state has too many keys/);
      refused++;
    }
  }
  assert.equal(refused, 1, "exactly the key that would exceed the cap is refused");
  assert.equal(Object.keys((await getState(base)).global).length, uiState.MAX_BUCKET_KEYS);
});

void test("PUT pr refuses a locator purr does not build", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  // An invalid repo name, a bare token, and the client's legacy owner/repo#n spelling: none is
  // a key the server mints, so none may split a PR's state into a second bucket.
  for (const named of ["github:github.com:-evil/purr#7", "L1", "octo/purr#7"]) {
    const response = await putJson(base, uiPr(named), { scope: "head" });
    assert.equal(response.status, 400, named);
    assert.deepEqual(await response.json(), { error: "invalid PR locator" }, named);
  }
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
  const files = readdirSync(join(dir, "ui"));
  assert.deepEqual(files, ["ui-state.v2.json"], "temp files are renamed, never left behind");
  // Complete and parseable — a torn write would fail here.
  const parsed: unknown = JSON.parse(readFileSync(join(dir, "ui", "ui-state.v2.json"), "utf8"));
  assert.ok(typeof parsed === "object" && parsed !== null && "global" in parsed);
});

void test("a torn/foreign file in place of the store degrades to empty rather than 500ing", async (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, "ui"), { recursive: true });
  writeFileSync(join(dir, "ui", "ui-state.v2.json"), '{"global":{"view":"spl');
  const base = await startTestServer(t);

  assert.deepEqual(await getState(base), { global: {}, prs: {}, session: {} });
  // ...and the next write repairs it.
  assert.equal((await putJson(base, "/api/ui-state/global", { view: "split" })).status, 200);
  assert.deepEqual((await getState(base)).global, { view: "split" });
});

void test("a well-formed file with garbage buckets keeps only what is shaped right", async (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, "ui"), { recursive: true });
  writeFileSync(
    join(dir, "ui", "ui-state.v2.json"),
    JSON.stringify({
      global: [1, 2],
      prs: { "github:github.com:o/r#1": "nope", "github:github.com:o/r#2": { scope: "head" } },
    }),
  );
  const base = await startTestServer(t);
  assert.deepEqual(await getState(base), {
    global: {},
    prs: { "github:github.com:o/r#2": { scope: "head" } },
    session: {},
  });
});

/* ------------------------------------------------------------ model: eviction */

void test("the least-recently-written PR buckets are evicted past the cap", (t) => {
  useTempStateDir(t);
  const state = uiState.load("/work/repo");
  for (let index = 0; index < uiState.MAX_PR_ENTRIES + 5; index++) {
    const result = uiState.patchPr(state, `o/r#${index}`, { scope: "head" });
    assert.deepEqual(result.rejected, {});
    // `touched` is a millisecond clock; force a distinct, increasing order.
    state.touched[`o/r#${index}`] = 1000 + index;
  }
  // One more write, to run the eviction with the forced ordering in place.
  uiState.patchPr(state, "o/r#fresh", { scope: "head" });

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
  await putJson(base, "/api/ui-state/session", { activeTab: "o/r#1" });
  await putJson(base, "/api/ui-state/session", { activeTab: null });
  assert.deepEqual((await getState(base)).session, { activeTab: null });
});

/* ------------------------------------------------ per-instance tab strips (S4) */

/** Runs `body` with `PURR_INSTANCE_KEY` set, so one process can act as two instances. */
const asInstance = async (key: string, body: () => Promise<void>): Promise<void> => {
  const previous = process.env.PURR_INSTANCE_KEY;
  process.env.PURR_INSTANCE_KEY = key;
  try {
    await body();
  } finally {
    if (previous === undefined) delete process.env.PURR_INSTANCE_KEY;
    else process.env.PURR_INSTANCE_KEY = previous;
  }
};

void test("two concurrent instances keep their own tab strips", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);

  await asInstance("/work/repo-a", async () => {
    await putJson(base, "/api/ui-state/session", { tabs: [{ owner: "o", repo: "a", number: 1 }] });
  });
  await asInstance("/work/repo-b", async () => {
    await putJson(base, "/api/ui-state/session", { tabs: [{ owner: "o", repo: "b", number: 2 }] });
  });

  // Neither instance's strip was clobbered by the other's write.
  await asInstance("/work/repo-a", async () => {
    assert.deepEqual((await getState(base)).session, {
      tabs: [{ owner: "o", repo: "a", number: 1 }],
    });
  });
  await asInstance("/work/repo-b", async () => {
    assert.deepEqual((await getState(base)).session, {
      tabs: [{ owner: "o", repo: "b", number: 2 }],
    });
  });
});

void test("the desktop app keeps one strip, whatever directory its server runs in", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t, "desktop");
  const home = process.cwd();
  t.after(() => process.chdir(home));

  // The shell picks the server's directory (a build's bundle folder moves with
  // every build); neither that nor the CLI's instance key may split the strip.
  process.chdir(tmpDir(t, "purr-build-a-"));
  await asInstance("/work/repo-a", async () => {
    await putJson(base, "/api/ui-state/session", { tabs: [{ owner: "o", repo: "a", number: 1 }] });
  });
  process.chdir(tmpDir(t, "purr-build-b-"));
  await asInstance("/work/repo-b", async () => {
    assert.deepEqual((await getState(base)).session, {
      tabs: [{ owner: "o", repo: "a", number: 1 }],
    });
  });
  // On disk, the only strip is the desktop's, under its fixed key.
  assert.deepEqual(Object.keys(uiState.load("/work/other").sessions), [uiState.DESKTOP_INSTANCE]);
});

void test("a tab strip saved by the earlier desktop app at / is adopted as the desktop app's own", async (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(join(dir, "ui"), { recursive: true });
  writeFileSync(
    join(dir, "ui", "ui-state.json"),
    JSON.stringify({
      version: 1,
      global: {},
      prs: {},
      sessions: { "/": { tabs: [{ owner: "o", repo: "r", number: 1 }] } },
      touched: {},
    }),
  );
  const base = await startTestServer(t, "desktop");
  const state = await getState(base);
  assert.deepEqual(state.session, {
    tabs: [
      {
        host: "github.com",
        locator: "github:github.com:o/r#1",
        repoPath: "o/r",
        repoName: "r",
        repoOwner: "o",
        scopes: scopesOf("o", "r"),
        number: 1,
      },
    ],
  });
});

void test("a tab strip saved at / is not adopted by a CLI server", async (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(join(dir, "ui"), { recursive: true });
  writeFileSync(
    join(dir, "ui", "ui-state.json"),
    JSON.stringify({
      version: 1,
      global: {},
      prs: {},
      sessions: { "/": { tabs: [{ owner: "o", repo: "r", number: 1 }] } },
      touched: {},
    }),
  );
  const base = await startTestServer(t);
  await asInstance("/work/repo", async () => {
    const state = await getState(base);
    assert.deepEqual(state.session, {});
  });
});

void test("when both / and desktop exist, the desktop server returns the desktop bucket", async (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(join(dir, "ui"), { recursive: true });
  writeFileSync(
    join(dir, "ui", "ui-state.json"),
    JSON.stringify({
      version: 1,
      global: {},
      prs: {},
      sessions: {
        "/": { tabs: [{ owner: "o", repo: "old", number: 1 }] },
        desktop: { tabs: [{ owner: "o", repo: "current", number: 2 }] },
      },
      touched: {},
    }),
  );
  const base = await startTestServer(t, "desktop");
  const state = await getState(base);
  assert.deepEqual(state.session, {
    tabs: [
      {
        host: "github.com",
        locator: "github:github.com:o/current#2",
        repoPath: "o/current",
        repoName: "current",
        repoOwner: "o",
        scopes: scopesOf("o", "current"),
        number: 2,
      },
    ],
  });
});

void test("display prefs stay SHARED across instances — last writer wins, by design", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  await asInstance("/work/repo-a", async () => {
    await putJson(base, "/api/ui-state/global", { theme: "dark", wrap: false });
  });
  await asInstance("/work/repo-b", async () => {
    // Set the theme in the other window; the first window's `wrap` is untouched.
    await putJson(base, "/api/ui-state/global", { theme: "light" });
    assert.deepEqual((await getState(base)).global, { theme: "light", wrap: false });
  });
  await asInstance("/work/repo-a", async () => {
    assert.deepEqual((await getState(base)).global, { theme: "light", wrap: false });
  });
});

void test("a pre-per-instance file's global tabs are adopted as this instance's session", async (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(join(dir, "ui"), { recursive: true });
  // Exactly what the earlier version wrote: the strip in the SHARED bucket.
  writeFileSync(
    join(dir, "ui", "ui-state.json"),
    JSON.stringify({
      version: 1,
      global: { view: "split", tabs: [{ owner: "o", repo: "r", number: 1 }], activeTab: "o/r#1" },
      prs: {},
      touched: {},
    }),
  );
  const base = await startTestServer(t);
  await asInstance("/work/only", async () => {
    const state = await getState(base);
    // The strip survives the upgrade, as this instance's own...
    assert.deepEqual(state.session, {
      tabs: [
        {
          host: "github.com",
          locator: "github:github.com:o/r#1",
          repoPath: "o/r",
          repoName: "r",
          repoOwner: "o",
          scopes: scopesOf("o", "r"),
          number: 1,
        },
      ],
      activeTab: "github:github.com:o/r#1",
    });
    // ...and is gone from the shared bucket, so the two cannot disagree.
    assert.deepEqual(state.global, { view: "split" });
  });
});

/* ------------------------------------------------------ eviction pins open tabs */

void test("eviction never drops a PR bucket belonging to an OPEN tab", (t) => {
  useTempStateDir(t);
  const state = uiState.load("/work/repo");
  // One PR is open in a tab but has NOT been written this session — exactly the
  // state a tab restored into the strip at boot and not yet clicked is in.
  const openKey = "github:github.com:o/r#1";
  uiState.patchPr(state, openKey, { path: "kept.ts" });
  state.touched[openKey] = 1; // the oldest thing in the store
  uiState.patchSession(state, "/work/repo", {
    tabs: [{ locator: openKey, repoPath: "o/r", number: 1 }],
  });

  for (let index = 0; index < uiState.MAX_PR_ENTRIES + 5; index++) {
    uiState.patchPr(state, `o/r#${1000 + index}`, { scope: "head" });
    state.touched[`o/r#${1000 + index}`] = 2000 + index;
  }
  uiState.patchPr(state, "o/r#9999", { scope: "head" });

  assert.ok(
    openKey in state.prs,
    "an open tab's file and split layout must survive, however old its bucket",
  );
  assert.deepEqual(state.prs[openKey], { path: "kept.ts" });
});

void test("eviction never drops the bucket of a local change's OPEN tab", (t) => {
  useTempStateDir(t);
  const state = uiState.load("/work/repo");
  // Shown as GitHub's `o/r#1`, keyed by its own locator.
  const openKey = "testlocal:local:sandbox#1";
  uiState.patchPr(state, openKey, { path: "kept.ts" });
  state.touched[openKey] = 1;
  uiState.patchSession(state, "/work/repo", {
    tabs: [{ owner: "o", repo: "r", number: 1, locator: openKey }],
  });
  for (let index = 0; index < uiState.MAX_PR_ENTRIES + 5; index++) {
    uiState.patchPr(state, `o/r#${1000 + index}`, { scope: "head" });
    state.touched[`o/r#${1000 + index}`] = 2000 + index;
  }
  uiState.patchPr(state, "o/r#9999", { scope: "head" });
  assert.deepEqual(state.prs[openKey], { path: "kept.ts" });
});

void test("session buckets are themselves capped", (t) => {
  useTempStateDir(t);
  const state = uiState.load("/work/repo");
  for (let index = 0; index < uiState.MAX_SESSIONS + 3; index++) {
    uiState.patchSession(state, `/work/repo-${index}`, { activeTab: `o/r#${index}` });
    state.sessionTouched[`/work/repo-${index}`] = 1000 + index;
  }
  assert.equal(Object.keys(state.sessions).length, uiState.MAX_SESSIONS);
  assert.ok(!("/work/repo-0" in state.sessions), "the least recently used instance is dropped");
});

/* ------------------------------------------------- the shared state directory */

void test("the UI-state file never becomes a phantom PR in the recents list", async (t) => {
  const dir = useTempStateDir(t);
  const base = await startTestServer(t);

  // One real saved session, plus a UI-state flush. Before the fix the UI-state
  // file was `<stateDir>/ui-state.json`, which `listSessions` reverse-parsed
  // into `{ repo: "ui-state/undefined", pr: NaN }` — and ranked FIRST, because it
  // is rewritten on every flush and so always has the newest mtime.
  store.save("octo/purr", 7, { collapsed: [], notes: [], marks: [], acks: [] }, "github.com");
  await putJson(base, "/api/ui-state/global", { view: "split" });
  await putJson(base, uiPr(L7), { path: "a.ts" });

  assert.deepEqual(
    store.listSessions("github.com").map((entry) => `${entry.repo}#${entry.pr}`),
    ["octo/purr#7"],
    "only the real session file may be reported",
  );
  // ...and it really did write something, so this is not vacuous.
  assert.deepEqual((await getState(base)).global, { view: "split" });
  assert.ok(existsSync(join(dir, "ui", "ui-state.v2.json")), "UI state lives under ui/");
  assert.ok(!existsSync(join(dir, "ui-state.json")), "and not in the session namespace");
});

void test("an outbox file is not reported as a session either", (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(dir, { recursive: true });
  store.save("octo/purr", 7, { collapsed: [], notes: [], marks: [], acks: [] }, "github.com");
  // Same misparse class: `Number("7.outbox")` is NaN.
  writeFileSync(join(dir, "octo__purr__7.outbox.json"), JSON.stringify({ entries: [] }));
  assert.deepEqual(
    store.listSessions("github.com").map((entry) => entry.repo),
    ["octo/purr"],
  );
});

void test("only owner__repo__N.json is treated as a session file", (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(dir, { recursive: true });
  for (const name of [
    "ui-state.json",
    "notes.json",
    "octo__purr.json",
    "octo__purr__.json",
    "octo__purr__abc.json",
    "octo__purr__7.outbox.json",
  ]) {
    writeFileSync(join(dir, name), "{}");
  }
  assert.deepEqual(store.listSessions("github.com"), [], "none of these name a PR");
  // The positive form still works.
  writeStateFile(dir, "octo/purr", 7);
  assert.deepEqual(
    store.listSessions("github.com").map((entry) => `${entry.repo}#${entry.pr}`),
    ["octo/purr#7"],
  );
});

void test("state saved by the pre-move version is imported, and its file is left for a downgrade", async (t) => {
  const dir = useTempStateDir(t);
  mkdirSync(dir, { recursive: true });
  // Exactly what the earlier version wrote, in the old place.
  writeFileSync(
    join(dir, "ui-state.json"),
    JSON.stringify({
      version: 1,
      global: { view: "split" },
      prs: { "octo/purr#7": { path: "a.ts" } },
      touched: {},
    }),
  );
  const base = await startTestServer(t);

  // Imported from the legacy path — no state is lost on upgrade.
  const before = await getState(base);
  assert.deepEqual(before.global, { view: "split" });
  assert.deepEqual(before.prs["github:github.com:octo/purr#7"], { path: "a.ts" });

  // Writes go to v2; the old file stays, for the older purr that reads it.
  const legacy = readFileSync(join(dir, "ui-state.json"), "utf8");
  await putJson(base, "/api/ui-state/global", { wrap: false });
  assert.ok(existsSync(join(dir, "ui", "ui-state.v2.json")));
  assert.ok(!existsSync(join(dir, "ui", "ui-state.json")), "no v1 file is written");
  assert.equal(readFileSync(join(dir, "ui-state.json"), "utf8"), legacy, "the legacy copy is kept");
  assert.deepEqual((await getState(base)).global, { view: "split", wrap: false });
  assert.deepEqual(store.listSessions("github.com"), [], "and it never showed up as a session");
});

void test("save reaps temp files a killed earlier save left behind", async (t) => {
  const dir = useTempStateDir(t);
  const uiPath = join(dir, "ui");
  mkdirSync(uiPath, { recursive: true });
  writeFileSync(join(uiPath, ".ui-state.999.abc.tmp"), "{ half-written");
  writeFileSync(join(uiPath, ".ui-state.import.999.abc.tmp"), "{ half-written");
  const base = await startTestServer(t);
  await putJson(base, "/api/ui-state/global", { view: "split" });
  assert.deepEqual(readdirSync(uiPath), ["ui-state.v2.json"]);
});

void test("the per-PR route bounds the PR number rather than minting a bucket per digit run", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  for (const number of ["0", "0000", "1234567890", "1".repeat(40)]) {
    const response = await putJson(base, uiPr(`github:github.com:octo/purr#${number}`), {
      path: "a.ts",
    });
    assert.notEqual(response.status, 200, `#${number} must not mint a bucket`);
  }
  assert.deepEqual((await getState(base)).prs, {});
  // A real number still works.
  assert.equal((await putJson(base, uiPr(L7), { path: "a.ts" })).status, 200);
});

/* ------------------------------------- "this PR is gone" is not "GitHub is down" */

/**
 * Everything `connectivity.ts` classifies as `api` used to become a generic 500,
 * and the client (rightly) reads 5xx as transient — so a DELETED PR rendered
 * "GitHub is unreachable, retry once you're back online" and sat there forever.
 * A subject-missing failure has to answer 404 with the real message.
 */
void test("a failure naming a missing ref/PR is a 404, not a 500", () => {
  const cases = [
    "fatal: couldn't find remote ref refs/pull/7/head",
    "fatal: bad object 0000000",
    "error: pathspec 'nope' did not match any file(s) known to git",
  ];
  for (const stderr of cases) {
    assert.equal(isSubjectMissingError({ stderr }), true, stderr);
  }
  // ...and it reads the message too, not only stderr.
  assert.equal(isSubjectMissingError(new Error("couldn't find remote ref refs/pull/9/head")), true);

  // GitHubApiError with NOT_FOUND or 404
  const notFoundGraphql = new GitHubApiError(
    "Could not resolve to a PullRequest with the number of 7.",
    {
      status: 200,
      headers: new Headers(),
      body: {},
      errors: [
        {
          type: "NOT_FOUND",
          message: "Could not resolve to a PullRequest with the number of 7.",
        },
      ],
    },
  );
  assert.equal(isSubjectMissingError(notFoundGraphql), true);

  const notFoundRest = new GitHubApiError("Not Found", {
    status: 404,
    headers: new Headers(),
    body: { message: "Not Found" },
  });
  assert.equal(isSubjectMissingError(notFoundRest), true);

  assert.equal(
    isSubjectMissingError(
      new SubjectNotFoundError('no pull requests found for branch "missing-branch"'),
    ),
    true,
  );
  assert.equal(
    isSubjectMissingError(
      new SubjectNotFoundError("could not resolve to a PullRequest: octo/smoke#1"),
    ),
    true,
  );
});

void test("an unreachable-GitHub or systemic failure is NOT reclassified as missing", () => {
  const transient = [
    "fatal: unable to access 'https://github.com/': Could not resolve host: github.com",
    "error connecting to api.github.com",
    "gh: API rate limit exceeded for user",
    "gh: Bad credentials (HTTP 401)",
    'Post "https://api.github.com/graphql": i/o timeout',
  ];
  for (const stderr of transient) {
    assert.equal(isSubjectMissingError({ stderr }), false, stderr);
  }
});

void test("a network-shaped failure still wins over the missing-subject check", (t) => {
  useTempStateDir(t);
  // Both shapes at once: unreachable is the more useful verdict, and the offline
  // path must keep priority so the retry affordance still appears.
  assert.equal(
    isSubjectMissingError({ stderr: "could not resolve host: github.com" }),
    false,
    "a DNS failure names no missing subject",
  );
});

void test("a session build that fails on a missing ref answers 404 through the route", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t);
  // The PR is read first; the clone that follows is what fails.
  gh.respondAlways("PurrPullRequest", rawPrResponse({ number: 7 }));
  t.after(
    setGitLauncherForTests(() => ({
      spawn: (_args) => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        setImmediate(() => {
          child.stderr.write("fatal: couldn't find remote ref refs/pull/7/head\n");
          child.emit("close", 128, null);
        });
        // oxlint-disable-next-line no-unsafe-type-assertion
        return child as unknown as ChildProcess;
      },
      execFile: (args) =>
        Promise.reject(
          new GitError(args, 128, "fatal: couldn't find remote ref refs/pull/7/head\n"),
        ),
    })),
  );
  const base = await startTestServer(t, { gh });

  const response = await fetch(prRoute(base, SMOKE(7), "session"));
  assert.equal(response.status, 404, "a gone PR is a verdict on the PR, not a server fault");
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const payload = (await response.json()) as { error?: string; detail?: string };
  assert.equal(payload.error, "git exited 128");
  assert.equal(payload.detail, "command failed");
});

void test("a session build that fails on an unreachable GitHub still answers 503", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t);
  // The PR is read first; the clone that follows is what fails.
  gh.respondAlways("PurrPullRequest", rawPrResponse({ number: 7 }));
  t.after(
    setGitLauncherForTests(() => ({
      spawn: (_args) => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        });
        setImmediate(() => {
          child.stderr.write(
            "fatal: unable to access 'https://github.com/': Could not resolve host: github.com\n",
          );
          child.emit("close", 128, null);
        });
        // oxlint-disable-next-line no-unsafe-type-assertion
        return child as unknown as ChildProcess;
      },
      execFile: (args) =>
        Promise.reject(
          new GitError(
            args,
            128,
            "fatal: unable to access 'https://github.com/': Could not resolve host: github.com\n",
          ),
        ),
    })),
  );
  const base = await startTestServer(t, { gh });

  const response = await fetch(prRoute(base, SMOKE(7), "session"));
  assert.equal(
    response.status,
    503,
    "unreachable keeps priority — the retry affordance depends on it",
  );
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const payload = (await response.json()) as { offline?: boolean };
  assert.equal(payload.offline, true);
});

void test("a systemic gh failure is still a 500, so the client reads it as transient", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t);
  gh.respond("!error:gh: Bad credentials (HTTP 401)");
  const base = await startTestServer(t, { gh });

  const response = await fetch(prRoute(base, SMOKE(7), "session"));
  assert.equal(response.status, 500, "an expired token is not a verdict on the PR");
});

void test("a route fails with 404 when an unknown branch target is requested", async (t) => {
  const stateDir = useTempStateDir(t);
  const root = tmpDir(t, "purr-scratch-");
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  writeStateFile(stateDir, "octo/smoke", 1, { collapsed: [], notes: [], repoPath: cloneDir });
  const gh = fakeGitHub(t);
  const base = await startTestServer(t, {
    gh: {
      ...gh,
      github: {
        ...gh.github,
        pullRequestLocated: () =>
          Promise.reject(
            new SubjectNotFoundError('no pull requests found for branch "missing-branch"'),
          ),
      },
    },
  });

  const response = await fetch(prRoute(base, SMOKE(1), "session"));
  assert.equal(response.status, 404);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const payload = (await response.json()) as { error?: string };
  assert.equal(payload.error, 'no pull requests found for branch "missing-branch"');
});

void test("GET .../merge reports an unresolvable PR as a boxError, keeping operations (async-merge §3.6)", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t);
  gh.respondWhen("MergeBox", JSON.stringify({ data: { repository: { pullRequest: null } } }));
  const base = await startTestServer(t, { gh });

  const response = await fetch(prRoute(base, SMOKE(1), "merge"));
  assert.equal(response.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const payload = (await response.json()) as {
    box: unknown;
    boxError?: { error: string };
    operations: unknown[];
  };
  assert.equal(payload.box, null);
  assert.match(payload.boxError?.error ?? "", /could not resolve to a PullRequest: octo\/smoke#1/);
  assert.ok(Array.isArray(payload.operations));
});

void test("the PR ui-state route bounds the number for GitHub's PRs and local changes alike", async (t) => {
  useTempStateDir(t);
  const base = await startTestServer(t);
  const route = (locator: string): string => `/api/ui-state/pr/${encodeURIComponent(locator)}`;
  for (const locator of ["github:github.com:octo/purr#7", "testlocal:local:purr#8"]) {
    assert.equal((await putJson(base, route(locator), { path: "a.ts" })).status, 200, locator);
  }
  for (const locator of [
    "github:github.com:octo/purr#1234567890",
    "testlocal:local:purr#1234567890",
  ]) {
    assert.notEqual((await putJson(base, route(locator), { path: "a.ts" })).status, 200, locator);
  }
  const { prs } = await getState(base);
  assert.deepEqual(Object.keys(prs).toSorted(), [
    "github:github.com:octo/purr#7",
    "testlocal:local:purr#8",
  ]);
});

void test("the changes open in any session are read from disk, and null is not none", (t) => {
  const dir = join(useTempStateDir(t), "ui");
  const file = join(dir, "ui-state.v2.json");
  assert.deepEqual(uiState.readOpenLocators(), new Set());
  const state = uiState.load("/one");
  uiState.patchSession(state, "/one", { tabs: [{ locator: L7 }, { number: 1 }, null] });
  uiState.patchSession(state, "/two", { tabs: [{ locator: SMOKE(1) }, { locator: L7 }] });
  uiState.patchSession(state, "/three", { tabs: "none" });
  uiState.save(state);
  assert.deepEqual(uiState.readOpenLocators(), new Set([L7, SMOKE(1)]));
  for (const broken of ["", "{", "[]", "null", "{}", '{"sessions":[]}']) {
    writeFileSync(file, broken);
    assert.equal(uiState.readOpenLocators(), null, broken);
  }
  rmSync(file);
  assert.deepEqual(uiState.readOpenLocators(), new Set());
  // One of an earlier purr, still to be imported, has tabs by other names.
  writeFileSync(join(dir, "ui-state.json"), "{}");
  assert.equal(uiState.readOpenLocators(), null);
});
