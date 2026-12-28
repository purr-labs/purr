// GET /api/prs/identity, exercised at the HTTP level against the REAL server —
// the tab strip's boot batch (design 2026-09-03-tab-identity-design.md §3 and
// §9's cases 22-27). Same lightweight pattern as browseRoute.test.ts: no PR
// session, no git scratch repo, a default-deny recording fake `gh`.
//
// The two facts every case here is really about: ONE gh call answers N tabs,
// and NOTHING about this route can open a session (which is what would spend
// three gh calls and, cold, a bare clone per tab).
//
// The fake GitHub client injected into startServer provides its own budget
// to the route's `prIdentities`.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { PrActivityPayload, PrIdentitiesPayload } from "@purr/api-types";

import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { createPoller } from "../src/poller.ts";
import { createPrIdentityProvider } from "../src/prIdentity.ts";
import * as connectivity from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { startServer } from "../src/server.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { signedInAccount } from "./helpers/signedInAccount.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const HEALTHY = { remaining: 4998, resetAt: "2099-01-01T01:00:00Z" };

/** Keeps the budget healthy for the DURATION of one test, whatever
 * that test does to it. */
const withHealthyBudget = (_t: TestContext, gh: FakeGitHub): void => {
  gh.github.budget.record("graphql", HEALTHY);
};

/** A throwaway state dir, so a `savedIdentity` fixture never touches the real
 * one (and so a test that writes none genuinely has no fallback to find). */
const useTempStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-identity-route-");
  mkdirSync(dir, { recursive: true });
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
  });
  return dir;
};

/** One saved review-state file — what `state.savedIdentity` reads for the
 * offline/first-boot fallback (§3.4). */
const writeSavedState = (dir: string, repo: string, number: number, title: string): void => {
  writeStateFile(dir, repo, number, { collapsed: [], notes: [], title });
};

const startTestServer = async (t: TestContext, fake: FakeGitHub): Promise<string> => {
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: fake.github,
    connectivity: fake.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return `http://127.0.0.1:${address.port}`;
};

const identityNode = (
  title: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  pullRequest: {
    title,
    headRefOid: "1111111111111111111111111111111111111111",
    isDraft: false,
    state: "OPEN",
    updatedAt: "2026-09-02T10:00:00Z",
    headRefName: "feat/widgets",
    baseRefName: "main",
    author: { login: "alice", __typename: "User" },
    ...overrides,
  },
});

const identityResponse = (aliases: Record<string, unknown>, { remaining = 4996 } = {}): string =>
  JSON.stringify({
    data: {
      ...aliases,
      rateLimit: { cost: 1, remaining, resetAt: "2099-01-01T01:00:00Z" },
    },
  });

/** Only the identity call — nothing else in this file's server sends a GraphQL
 * body naming `PrIdentityFields`. */
const identityRequests = (gh: FakeGitHub): FakeRecordedRequest[] =>
  gh.requests().filter((r) => {
    const q = typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {});
    return r.endpoint === "graphql" && q.includes("PrIdentityFields");
  });

const queryOf = (req: FakeRecordedRequest | undefined): string => {
  if (!req?.body) return "";
  if (typeof req.body === "string") {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parsed graphql query
    const parsed = JSON.parse(req.body) as { query?: string };
    return parsed.query ?? "";
  }
  if (typeof req.body === "object" && "query" in req.body) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parsed graphql query
    return (req.body as { query?: string }).query ?? "";
  }
  return "";
};

/** A tab's locator for `owner/repo#n` on `host`, as the strip sends and the answer keys it. */
const loc = (key: string, host = "github.com"): string => `github:${host}:${key}`;

/** The identity route asked for `keys` (each `owner/repo#n`) by their locators on `host`. */
const url = (base: string, keys: string[], host?: string): string =>
  `${base}/api/prs/identity?prs=${encodeURIComponent(keys.map((key) => loc(key, host)).join(","))}`;

/* --------------------------------------------------------- 22: one call, N refs */

void test("one gh call answers two refs, with the exact aliased document", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "PrIdentityFields",
    identityResponse({
      p0: identityNode("Add widgets to the settings modal", {
        additions: 120,
        deletions: 45,
        changedFiles: 4,
      }),
      p1: identityNode("Rework the gadget rail", {
        state: "MERGED",
        isDraft: true,
        headRefName: "feat/gadgets",
        baseRefName: "develop",
        author: { login: "dependabot", __typename: "Bot" },
      }),
    }),
  );

  const base = await startTestServer(t, gh);
  const before = Date.now();
  const response = await fetch(url(base, ["octo/purr#7", "octo/widgets#3"]));
  assert.equal(response.status, 200);
  const payload = await json<PrIdentitiesPayload>(response);
  const after = Date.now();

  const reqs = identityRequests(gh);
  assert.equal(reqs.length, 1, "N refs must cost exactly ONE GraphQL call");
  assert.equal(reqs[0]?.endpoint, "graphql");
  const query = queryOf(reqs[0]);
  assert.ok(
    query.includes(`p0: repository(owner:"octo",name:"purr"){ pullRequest(number:7)`),
    `alias p0 missing from: ${query}`,
  );
  assert.ok(
    query.includes(`p1: repository(owner:"octo",name:"widgets"){ pullRequest(number:3)`),
    `alias p1 missing from: ${query}`,
  );
  assert.ok(query.includes("rateLimit{cost remaining resetAt}"), "rateLimit must be selected");
  assert.ok(
    query.includes("fragment PrIdentityFields on PullRequest {"),
    "the shared fragment must be sent once",
  );
  assert.match(query, /\badditions\b/);
  assert.match(query, /\bdeletions\b/);
  assert.match(query, /\bchangedFiles\b/);

  assert.equal(payload.remote.status, "ok");
  const first = payload.identities[loc("octo/purr#7")];
  const second = payload.identities[loc("octo/widgets#3")];
  assert.equal(first?.title, "Add widgets to the settings modal");
  assert.equal(first?.author, "alice");
  assert.equal(first?.authorIsBot, false);
  assert.equal(first?.state, "OPEN");
  assert.equal(first?.headRefName, "feat/widgets");
  assert.equal(first?.baseRefName, "main");
  assert.equal(first?.updatedAt, "2026-09-02T10:00:00Z");
  assert.equal(first?.additions, 120);
  assert.equal(first?.deletions, 45);
  assert.equal(first?.changedFiles, 4);
  assert.equal(second?.title, "Rework the gadget rail");
  assert.equal(second?.state, "MERGED");
  assert.equal(second?.isDraft, true);
  assert.equal(second?.author, "dependabot", "a Bot's login is the plain slug in GraphQL");
  assert.equal(second?.authorIsBot, true);
  const asOf = Date.parse(first?.asOf ?? "");
  assert.ok(asOf >= before && asOf <= after, `asOf ${first?.asOf} is outside the test's clock`);
});

/* -------------------------------------------------- 23: budget, once per call */

void test("the call reserves ONE point whatever N is, and a second identical request is a cache hit", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  // 201 against a 200-point reserve floor, for THREE refs: exactly enough for
  // ONE reservation and not enough for one per ref. Reserving per ref (or per
  // alias) would be refused here, which is what makes the `ok` below a real
  // pin on "one reservation whatever N is" rather than a restatement of it.
  gh.github.budget.record("graphql", { remaining: 201, resetAt: "2026-09-03T01:00:00Z" });
  gh.respondWhen(
    "PrIdentityFields",
    identityResponse(
      { p0: identityNode("A"), p1: identityNode("B"), p2: identityNode("C") },
      {
        remaining: 208,
      },
    ),
  );

  const base = await startTestServer(t, gh);
  const keys = ["octo/purr#7", "octo/purr#8", "octo/widgets#3"];
  const first = await json<PrIdentitiesPayload>(await fetch(url(base, keys)));
  assert.equal(first.remote.status, "ok");
  assert.equal(Object.keys(first.identities).length, 3);
  assert.equal(
    gh.github.budget.snapshot("graphql").remaining,
    208,
    "the in-band rateLimit of the ONE call is what the meter records — not 3 reservations",
  );

  // The same key set again inside the 30s TTL: served from the single-flight
  // cache, so no second spend for a StrictMode double mount or a reload.
  const second = await json<PrIdentitiesPayload>(await fetch(url(base, keys)));
  assert.deepEqual(second.identities, first.identities);
  assert.equal(identityRequests(gh).length, 1, "the repeat must not spawn another call");
});

void test("a refused reservation answers 'budget', spawns nothing, and still serves saved titles", async (t) => {
  const stateDir = useTempStateDir(t);
  writeSavedState(stateDir, "octo/purr", 7, "A title from the last session build");
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  // 200 remaining against a 200-point reserve floor: the gate must refuse.
  gh.github.budget.record("graphql", { remaining: 200, resetAt: "2099-01-01T01:00:00.000Z" });
  // No canned response at all: a spawn here is a bug, not an unlucky race.

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.ok(payload.remote.nextAttemptAt);
  delete payload.remote.nextAttemptAt;
  assert.deepEqual(payload.remote, {
    status: "budget",
    resetAt: "2099-01-01T01:00:00.000Z",
    remaining: 200,
  });
  assert.equal(identityRequests(gh).length, 0, "the gate must refuse BEFORE any gh call");
  assert.deepEqual(Object.keys(payload.identities), [loc("octo/purr#7")]);
  assert.deepEqual(
    payload.identities[loc("octo/purr#7")]?.title,
    "A title from the last session build",
  );
});

/* ------------------------------------------------------ 24: per-alias failure */

void test("a per-alias NOT_FOUND drops that key only — the rest of the strip still answers", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  // Exactly what live GitHub + gh do here: HTTP 200, complete data for every
  // other alias, an `errors[]` entry pathed at the failing one — and a NON-ZERO
  // gh exit (verified live; see `github.pullRequestIdentities`).
  gh.respondWhen(
    "PrIdentityFields",
    `!partial:${JSON.stringify({
      data: {
        p0: identityNode("Add widgets to the settings modal"),
        p1: { pullRequest: null },
        rateLimit: { cost: 1, remaining: 4996, resetAt: "2026-09-03T01:00:00Z" },
      },
      errors: [
        {
          type: "NOT_FOUND",
          path: ["p1", "pullRequest"],
          message: "Could not resolve to a PullRequest with the number of 3.",
        },
      ],
    })}`,
  );

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.equal(payload.remote.status, "ok", "one dead tab is not a failed call");
  assert.deepEqual(Object.keys(payload.identities), [loc("octo/purr#7")]);
  assert.equal(payload.identities[loc("octo/purr#7")]?.title, "Add widgets to the settings modal");
});

/* ------------------------------------------------------------- 25: offline */

void test("offline answers 'offline' with the saved titles of every previously-opened tab", async (t) => {
  const stateDir = useTempStateDir(t);
  writeSavedState(stateDir, "octo/purr", 7, "Add widgets to the settings modal");
  const conn = connectivity.createConnectivity();
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: conn,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen("PrIdentityFields", { reject: "network" });

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.equal(payload.remote.status, "offline");
  const saved = payload.identities[loc("octo/purr#7")];
  assert.equal(saved?.title, "Add widgets to the settings modal");
  assert.deepEqual(
    Object.keys(saved ?? {}).toSorted(),
    ["asOf", "ref", "title"],
    "a saved state file knows the title (and the ref it answers for) and NOTHING else — no invented author/state",
  );
  assert.ok(!Number.isNaN(Date.parse(saved?.asOf ?? "")), "asOf is the state file's own mtime");
  assert.equal(
    payload.identities[loc("octo/widgets#3")],
    undefined,
    "a PR never opened before has no fallback to serve",
  );
});

void test("an Enterprise tab never shows the saved title of github.com's PR of the same name", async (t) => {
  const host = "ghe.example.com";
  const stateDir = useTempStateDir(t);
  writeSavedState(stateDir, "octo/smoke", 1, "github.com title");
  const conn = connectivity.createConnectivity();
  const gh = fakeGitHub(t, {
    host,
    defaultDeny: true,
    connectivity: conn,
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat")],
    }),
  });
  withHealthyBudget(t, gh);
  gh.respondWhen("PrIdentityFields", { reject: "network" });
  const base = await startTestServer(t, gh);
  const savedTitle = async (): Promise<string | undefined> => {
    const payload = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/smoke#1"], host)));
    assert.equal(payload.remote.status, "offline");
    return payload.identities[loc("octo/smoke#1", host)]?.title;
  };

  assert.equal(await savedTitle(), undefined);
  writeSavedState(join(stateDir, host), "octo/smoke", 1, "enterprise title");
  assert.equal(await savedTitle(), "enterprise title");
});

/* ---------------------------------------------------------- 26: rate limit */

void test("a rate limit answers 'rate-limited', closes the bucket, and the next request spawns nothing", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  gh.github.budget.record("graphql", HEALTHY);
  const resetUnix = Math.floor(Date.now() / 1000) + 3600;
  gh.respondWhen("PrIdentityFields", {
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(resetUnix),
    },
    body: { message: "API rate limit exceeded for user ID 1" },
  });

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(payload.remote.status, "rate-limited");
  assert.notEqual(
    gh.github.budget.snapshot("graphql").exhaustedUntil,
    null,
    "a 403 must close the bucket for every OTHER surface too, not just this cache entry",
  );

  // A DIFFERENT key set, so the single-flight cache cannot be what saves it:
  // the closed bucket must refuse before spawning.
  const after = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/widgets#3"])));
  assert.equal(after.remote.status, "rate-limited");
  assert.equal(
    identityRequests(gh).length,
    1,
    "the second request must be refused by the gate, not by GitHub again",
  );
});

/* ------------------ a rate limit that still carries `data` */

void test("a RATE_LIMITED body that still carries `data` is a failure, not a partial success", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  gh.github.budget.record("graphql", HEALTHY);
  // GitHub can terminate a query PARTWAY through the limit: HTTP 200, one alias
  // resolved, an `errors[]` entry of type RATE_LIMITED, and `rateLimit` in
  // `data`. Read as "partial data" (some aliases resolved, so surely an
  // answer), it would report the whole batch `ok`, never close the bucket, and
  // leave the client marking every tab answered for the rest of the page
  // session. The one resolved identity is deliberately dropped with it: a
  // reported failure the client will retry beats one good tab and five silently
  // abandoned ones.
  // A real reopening time, computed rather than hard-coded: the budget EXPIRES
  // an exhaustion whose `resetAt` has already passed, so a fixed literal would
  // make this pass or fail depending on the date the suite runs.
  const resetAt = new Date(Date.now() + 60 * 60_000).toISOString();
  gh.respondWhen(
    "PrIdentityFields",
    `!partial:${JSON.stringify({
      data: {
        p0: identityNode("Answered before the limit hit"),
        p1: null,
        rateLimit: { cost: 0, remaining: 0, resetAt },
      },
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    })}`,
  );

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.equal(payload.remote.status, "rate-limited");
  assert.deepEqual(payload.identities, {});
  const snapshot = gh.github.budget.snapshot("graphql");
  assert.notEqual(snapshot.exhaustedUntil, null, "the bucket must close for every other surface");
  assert.equal(
    snapshot.resetAt,
    resetAt,
    "the response's OWN resetAt is what the bucket waits for — no `gh api rate_limit` lookup",
  );
});

void test("a body whose every alias failed is a failure, even with no RATE_LIMITED type", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "PrIdentityFields",
    `!partial:${JSON.stringify({
      data: { p0: null, p1: { pullRequest: null }, rateLimit: { cost: 1, remaining: 4900 } },
      errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
    })}`,
  );

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.equal(
    payload.remote.status,
    "error",
    "nothing was answered — reporting `ok` would mark every tab done",
  );
  assert.match(payload.remote.message ?? "", /not accessible/);
});

/* -------- a recovered partial body proves GitHub is reachable */

void test("offline due requests are skipped without dispatching to GitHub", async (t) => {
  useTempStateDir(t);
  const conn = connectivity.createConnectivity();
  conn.reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  assert.equal(conn.isOnline(), false, "precondition: purr believes it is offline");
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: conn,
  });
  withHealthyBudget(t, gh);

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.equal(payload.remote.status, "offline");
  assert.equal(identityRequests(gh).length, 0, "offline due request must not dispatch to GitHub");
});

/* ------------------------------------------------- 27: key parsing and the cap */

void test("a malformed key is a 400", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  const base = await startTestServer(t, gh);
  const response = await fetch(`${base}/api/prs/identity?prs=not-a-valid-key`);
  assert.equal(response.status, 400);
});

void test("70 keys are capped at 64 aliases, and duplicates collapse", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondAlways("PrIdentityFields", identityResponse({ p0: identityNode("A") }));

  const base = await startTestServer(t, gh);
  const keys = Array.from({ length: 70 }, (_, i) => `octo/purr#${i + 1}`);
  assert.equal((await fetch(url(base, keys))).status, 200);
  const reqs = identityRequests(gh);
  assert.equal(reqs.length, 2, "64 capped keys split into two batches of <= 50");
  const sizes = reqs.map((r) => (queryOf(r).match(/\bp\d+: repository\(/g) ?? []).length);
  assert.deepEqual(sizes, [50, 14], "batches of <= 50: [50, 14]");
  assert.ok(
    queryOf(reqs[1]).includes("pullRequest(number:64)"),
    "the 64th key is the last one sent",
  );
  assert.ok(!queryOf(reqs[0]).includes("pullRequest(number:65)"), "keys past the cap are dropped");
  assert.ok(!queryOf(reqs[1]).includes("pullRequest(number:65)"), "keys past the cap are dropped");

  const repeated = Array.from({ length: 5 }, () => "octo/gadgets#9");
  assert.equal((await fetch(url(base, repeated))).status, 200);
  const dedupedReqs = identityRequests(gh);
  assert.equal(dedupedReqs.length, 3);
  const deduped = queryOf(dedupedReqs[2]);
  assert.equal(
    deduped.match(/\bp\d+: repository\(/g)?.length ?? 0,
    1,
    "a repeated key costs one alias, not five",
  );
});

/* ------------------------------------------------------------- same-origin */

void test("GET /api/prs/identity rejects a cross-origin request", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  const base = await startTestServer(t, gh);
  const response = await fetch(url(base, ["octo/purr#7"]), {
    headers: { origin: "https://evil.example" },
  });
  assert.equal(response.status, 403);
});

/* ----------------------------------------------- the route opens no session */

void test("no prs param answers an empty payload without spawning anything", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(await fetch(`${base}/api/prs/identity`));
  assert.deepEqual(payload.identities, {});
  assert.equal(payload.remote.status, "ok");
  assert.equal(gh.requests().length, 0);
});

/* ------------------------------------------------------------- 28: stack */

void test("stack round-trips through the identity route; the offline floor never invents one", async (t) => {
  const stateDir = useTempStateDir(t);
  writeSavedState(stateDir, "octo/purr", 7, "Add widgets to the settings modal");
  const conn = connectivity.createConnectivity();
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: conn,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "PrIdentityFields",
    identityResponse({
      p0: identityNode("Add widgets to the settings modal", {
        stackEntry: { position: 23 },
        stack: {
          number: 131,
          size: 25,
          baseRefName: "main",
          entries: {
            nodes: [
              {
                position: 23,
                pullRequest: {
                  number: 7,
                  title: "Add widgets to the settings modal",
                  state: "OPEN",
                  isDraft: false,
                  headRefName: "feat/widgets",
                },
              },
            ],
          },
        },
      }),
    }),
  );

  const onlineBase = await startTestServer(t, gh);
  const online = await json<PrIdentitiesPayload>(await fetch(url(onlineBase, ["octo/purr#7"])));
  assert.equal(online.identities[loc("octo/purr#7")]?.stack?.number, 131);
  assert.equal(online.identities[loc("octo/purr#7")]?.stack?.layers[0]?.number, 7);
  // Each layer carries its locator, in the identity answer and in the activity answer.
  assert.equal(
    online.identities[loc("octo/purr#7")]?.stack?.layers[0]?.locator,
    "github:github.com:octo/purr#7",
  );
  const activity = await json<Record<string, PrActivityPayload>>(
    await fetch(`${onlineBase}/api/activity?prs=${encodeURIComponent(loc("octo/purr#7"))}`),
  );
  const activityStack = activity[loc("octo/purr#7")]?.stack;
  assert.ok(activityStack && "layers" in activityStack, JSON.stringify(activity));
  assert.equal(activityStack.layers[0]?.locator, "github:github.com:octo/purr#7");

  // The offline floor (a saved review-state file) knows only title/asOf —
  // §9's rule that a source that doesn't know reports absent, not null. A
  // FRESH server (its own 30s identity cache, `src/prIdentity.ts`) so this
  // second call actually reaches `gh` instead of replaying the cached "ok"
  // above for the same key.
  gh.respondWhen("PrIdentityFields", { reject: "network" });
  const offlineBase = await startTestServer(t, gh);
  const offline = await json<PrIdentitiesPayload>(await fetch(url(offlineBase, ["octo/purr#7"])));
  assert.equal(offline.remote.status, "offline");
  assert.equal("stack" in (offline.identities[loc("octo/purr#7")] ?? {}), false);
});

/* ------------------------------------------------- 29: account changes */

void test("signing back in re-asks GitHub instead of serving the signed-out answer", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondAlways(
    "PrIdentityFields",
    identityResponse({
      p0: identityNode("Add widgets to the settings modal", {
        stackEntry: { position: 1 },
        stack: { number: 314, size: 2, baseRefName: "main", entries: { nodes: [] } },
      }),
    }),
  );
  const base = await startTestServer(t, gh);

  await gh.account.signOut();
  const signedOut = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(signedOut.remote.status, "error");

  await gh.account.useGh(null);
  const signedIn = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(signedIn.remote.status, "ok", "the signed-out answer must not outlive sign-in");
  assert.equal(signedIn.identities[loc("octo/purr#7")]?.stack?.number, 314);
});

void test("a different user never gets the previous user's cached answer", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondAlways(
    "PrIdentityFields",
    identityResponse({ p0: identityNode("Add widgets to the settings modal") }),
  );
  const base = await startTestServer(t, gh);

  await fetch(url(base, ["octo/purr#7"]));
  assert.equal(identityRequests(gh).length, 1);

  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  await fetch(url(base, ["octo/purr#7"]));
  assert.equal(identityRequests(gh).length, 2, "a principal change must drop the identity cache");
});

void test("identity: rate-limited reservation preserves resetAt and sets nextAttemptAt", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const resetAt = new Date(Date.now() + 65_000).toISOString();
  gh.github.budget.markExhausted("graphql", resetAt);

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(payload.remote.status, "rate-limited");
  assert.equal(payload.remote.resetAt, resetAt);
  assert.equal(payload.remote.nextAttemptAt, resetAt);
});

void test("two refs observed in two batches, one ok and one failed: remote.status reflects the more recent attempt; nextAttemptAt is the min deadline", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  // Batch 1: octo/purr#7 succeeds
  gh.respondWhen("PrIdentityFields", identityResponse({ p0: identityNode("PR 7") }));

  const base = await startTestServer(t, gh);
  const first = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(first.remote.status, "ok");
  assert.equal(first.identities[loc("octo/purr#7")]?.title, "PR 7");

  // Batch 2: octo/widgets#3 fails with error
  gh.respondWhen(
    "PrIdentityFields",
    `!partial:${JSON.stringify({
      data: { p0: null },
      errors: [{ type: "FORBIDDEN", message: "Forbidden" }],
    })}`,
  );

  const second = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/widgets#3"])));
  assert.equal(second.remote.status, "error");

  // Now query both together: remote.status reflects the more recent attempt (error)
  // and nextAttemptAt is the min deadline
  const combined = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.equal(
    combined.remote.status,
    "error",
    "remote.status reflects the most recent attempt among requested refs",
  );
  assert.ok(combined.nextAttemptAt, "nextAttemptAt must be reported");
  assert.equal(
    combined.nextAttemptAt,
    second.nextAttemptAt ?? second.remote.nextAttemptAt,
    "nextAttemptAt is the min deadline among requested refs",
  );
  assert.equal(combined.identities[loc("octo/purr#7")]?.title, "PR 7");
});

void test("repeated route calls inside a ref's failure backoff make no GitHub call", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "PrIdentityFields",
    `!partial:${JSON.stringify({
      data: { p0: null },
      errors: [{ type: "FORBIDDEN", message: "Forbidden" }],
    })}`,
  );

  const base = await startTestServer(t, gh);
  const first = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(first.remote.status, "error");
  assert.equal(identityRequests(gh).length, 1);

  // Second call inside failure backoff (within 30s)
  const second = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(identityRequests(gh).length, 1, "no second GitHub call inside failure backoff");
  assert.equal(second.remote.status, "error");
});

void test("after an account change the backoff is cleared and the open lease kept", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  // Fail under Account 1
  gh.respondWhen(
    "PrIdentityFields",
    `!partial:${JSON.stringify({
      data: { p0: null },
      errors: [{ type: "FORBIDDEN", message: "Forbidden" }],
    })}`,
  );

  const base = await startTestServer(t, gh);
  await fetch(url(base, ["octo/purr#7"]));
  assert.equal(identityRequests(gh).length, 1);

  // Switch account to Account 2
  await gh.account.switchUser("token_user2", { id: "U_user2", login: "user2" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Succeed under Account 2
  gh.respondWhen("PrIdentityFields", identityResponse({ p0: identityNode("PR 7 for User 2") }));

  const second = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(
    identityRequests(gh).length,
    2,
    "account switch clears failure backoff and makes new GitHub call",
  );
  assert.equal(second.remote.status, "ok");
  assert.equal(second.identities[loc("octo/purr#7")]?.title, "PR 7 for User 2");
});

void test("answers from records without a second GitHub call within the interval", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen("PrIdentityFields", identityResponse({ p0: identityNode("Title 1") }));

  const base = await startTestServer(t, gh);
  const first = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(first.identities[loc("octo/purr#7")]?.title, "Title 1");
  assert.equal(identityRequests(gh).length, 1);

  // Repeated call within 5m interval
  const second = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(second.identities[loc("octo/purr#7")]?.title, "Title 1");
  assert.equal(identityRequests(gh).length, 1, "served from records without second call");
});

void test("a never-observed PR is fetched once synchronously", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "PrIdentityFields",
    identityResponse({ p0: identityNode("Synchronous First Fetch") }),
  );

  const base = await startTestServer(t, gh);
  const res = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#99"])));
  assert.equal(res.identities[loc("octo/purr#99")]?.title, "Synchronous First Fetch");
  assert.equal(identityRequests(gh).length, 1);
});

void test("observedAt, inaccessible and nextAttemptAt are reported", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "PrIdentityFields",
    `!partial:${JSON.stringify({
      data: {
        p0: identityNode("Available PR"),
        p1: { pullRequest: null },
        rateLimit: { cost: 1, remaining: 4990, resetAt: "2026-09-03T01:00:00Z" },
      },
      errors: [
        {
          type: "NOT_FOUND",
          path: ["p1", "pullRequest"],
          message: "Could not resolve",
        },
      ],
    })}`,
  );

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#1", "octo/purr#2"])),
  );
  assert.equal(payload.identities[loc("octo/purr#1")]?.title, "Available PR");
  assert.ok(payload.identities[loc("octo/purr#1")]?.observedAt, "observedAt must be present");
  assert.ok(payload.identities[loc("octo/purr#1")]?.headRefOid, "headRefOid must be present");
  assert.deepEqual(
    payload.inaccessible,
    [loc("octo/purr#2")],
    "NOT_FOUND PR is listed in inaccessible",
  );
  assert.equal(
    payload.identities[loc("octo/purr#2")],
    undefined,
    "inaccessible PR has no identities entry",
  );
  assert.ok(payload.nextAttemptAt !== undefined, "nextAttemptAt must be present on payload");
});

void test("signed out → nextAttemptAt null and saved titles", async (t) => {
  const stateDir = useTempStateDir(t);
  writeSavedState(stateDir, "octo/purr", 7, "Saved Title For Signed Out");
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  const base = await startTestServer(t, gh);

  await gh.account.signOut();
  const payload = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(payload.identities[loc("octo/purr#7")]?.title, "Saved Title For Signed Out");
  assert.equal(payload.nextAttemptAt, null, "signed out must report nextAttemptAt null");
  assert.equal(identityRequests(gh).length, 0, "signed out makes no GitHub call");
});

const probeRefA = { owner: "o", repo: "r", number: 1 };
const probeIdentity = (title = "remote") => ({
  title,
  headRefOid: "A",
  asOf: "2026-01-01T00:00:00Z",
});

for (const reason of ["route", "activation"] as const) {
  void test(`${reason} must skip offline calls, not merely back off after one`, async (t) => {
    let calls = 0;
    const p = createPoller({
      account: signedInAccount,
      now: () => 1000,
      connectivity: { isOnline: () => false },
      fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
      fetchIdentitiesDetailed: async () => {
        calls++;
        throw new Error("offline");
      },
    });
    t.after(() => p.stop());
    await p.identityTier.ensure([probeRefA], reason);
    const deadline = p.identityTier.nextAttemptAt(probeRefA);
    await p.identityTier.ensure([probeRefA], reason);
    assert.equal(
      p.identityTier.nextAttemptAt(probeRefA),
      deadline,
      "repeat within backoff must not extend it",
    );
    assert.equal(calls, 0, `${reason} cannot dispatch while offline`);
  });
}

void test("route ensure batches at most fifty refs per reserved point", async (t) => {
  const sizes: number[] = [];
  let points = 0;
  const budget = {
    reserveFor: () => {
      points++;
      return { ok: true as const };
    },
    markExhausted: () => {},
    snapshot: () => ({ remaining: 5000, limit: 5000, resetAt: null, exhaustedUntil: null }),
  };
  const p = createPoller({
    account: signedInAccount,
    budget,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: async (refs) => {
      sizes.push(refs.length);
      return { byKey: {} };
    },
  });
  t.after(() => p.stop());
  await p.identityTier.ensure(
    Array.from({ length: 64 }, (_, i) => ({ ...probeRefA, number: i + 1 })),
    "route",
  );
  assert.deepEqual(sizes, [50, 14]);
  assert.equal(points, 2);
});

void test("remote.remaining belongs to the chosen attempt, not an unrelated later budget state", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  let points = 900;
  const budget = {
    reserveFor: () => ({ ok: true as const }),
    markExhausted: () => {},
    snapshot: () => ({ remaining: points, limit: 5000, resetAt: null, exhaustedUntil: null }),
  };
  const p = createPoller({
    account: gh.account,
    budget,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: async () => ({
      byKey: { "o/r#1": { kind: "ok", identity: probeIdentity() } },
    }),
  });
  t.after(() => p.stop());
  const provider = createPrIdentityProvider({
    poller: p,
    skips: p.skips,
    saved: () => null,
  });
  const first = await provider([probeRefA]);
  assert.equal(first.remote.remaining, 900);
  points = 123;
  const second = await provider([probeRefA]);
  assert.equal(
    second.remote.remaining,
    900,
    "unrelated spending must not rewrite attempt metadata",
  );
});

void test("automatic scheduling refreshes a spread batch every identity interval", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let clock = 0;
  const times: number[] = [];
  const refs = Array.from({ length: 65 }, (_, i) => ({ ...probeRefA, number: i + 1 }));
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: async (batch) => {
      if (batch.some((r) => r.number === 65)) times.push(clock);
      return {
        byKey: Object.fromEntries(
          batch.map((r) => [
            `o/r#${r.number}`,
            { kind: "ok", identity: probeIdentity(String(r.number)) },
          ]),
        ),
      };
    },
  });
  t.after(() => p.stop());
  p.noteOpen(refs);
  const advance = async (ms: number) => {
    clock += ms;
    t.mock.timers.tick(ms);
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };
  await advance(300000);
  await advance(150000);
  p.noteOpen(refs);
  await advance(150000);
  p.noteOpen(refs);
  await advance(150000);
  await advance(150000);
  assert.equal(times.length, 2);
  assert.equal(
    times[1]! - times[0]!,
    300000,
    "spread batches must not fall to a ten-minute cadence",
  );
});

const flushAsync = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

void test("scheduled identity fetch cancelled by account reset produces no unhandled rejection", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const entered = Promise.withResolvers<void>();
  const p = createPoller({
    account: gh.account,
    identityIntervalMs: 5,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: () => {
      entered.resolve();
      return new Promise(() => {});
    },
  });
  t.after(() => p.stop());
  p.noteOpen([probeRefA]);
  await entered.promise;
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60000);
  await gh.account.lease();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

void test("scheduled identity fetch cancelled by poller stop produces no unhandled rejection", async (t) => {
  const entered = Promise.withResolvers<void>();
  const p = createPoller({
    account: signedInAccount,
    identityIntervalMs: 5,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: () => {
      entered.resolve();
      return new Promise(() => {});
    },
  });
  t.after(() => p.stop());
  p.noteOpen([probeRefA]);
  await entered.promise;
  p.stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

void test("regular open-list heartbeats do not indefinitely postpone the first observation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 1000;
  let calls = 0;
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: async () => {
      calls++;
      return { byKey: { "o/r#1": { kind: "ok", identity: probeIdentity() } } };
    },
  });
  t.after(() => p.stop());
  p.noteOpen([probeRefA]);
  for (let i = 0; i < 8; i++) {
    clock += 60000;
    t.mock.timers.tick(60000);
    await flushAsync();
    p.noteOpen([probeRefA]);
  }
  assert.ok(
    calls > 0,
    "an open PR must be observed even while its open lease is refreshed every minute",
  );
});

void test("account reset re-arms observation for surviving open leases", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 1000;
  let calls = 0;
  const gh = fakeGitHub(t);
  await gh.account.lease();
  const p = createPoller({
    account: gh.account,
    now: () => clock,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: async () => {
      calls++;
      return { byKey: { "o/r#1": { kind: "ok", identity: probeIdentity() } } };
    },
  });
  t.after(() => p.stop());
  p.noteOpen([probeRefA]);
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60000);
  await gh.account.lease();
  assert.equal(p.isOpen(probeRefA), true);
  clock += 300000;
  t.mock.timers.tick(300000);
  await flushAsync();
  assert.equal(calls, 1, "new account must observe surviving open ref without another route read");
});

void test("route offline backoff re-arms an earlier due timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 1000;
  let online = false;
  let calls = 0;
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    connectivity: { isOnline: () => online },
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: async () => {
      calls++;
      return { byKey: { "o/r#1": { kind: "ok", identity: probeIdentity() } } };
    },
  });
  t.after(() => p.stop());
  p.noteOpen([probeRefA]);
  await p.identityTier.ensure([probeRefA], "route");
  assert.equal(p.identityTier.nextAttemptAt(probeRefA), 31000);
  online = true;
  clock = 31000;
  t.mock.timers.tick(30000);
  await flushAsync();
  assert.equal(calls, 1, "retry should run at recorded backoff, not original five-minute wake");
});

void test("past equal deadlines coalesce and stop clears the remaining timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 1000;
  let calls = 0;
  const refs = Array.from({ length: 50 }, (_, i) => ({ ...probeRefA, number: i + 1 }));
  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: async (batch) => {
      calls++;
      return {
        byKey: Object.fromEntries(
          batch.map((r) => [
            `o/r#${r.number}`,
            { kind: "ok", identity: probeIdentity(String(r.number)) },
          ]),
        ),
      };
    },
  });
  t.after(() => p.stop());
  p.noteOpen(refs);
  await p.identityTier.ensure(refs, "route");
  assert.equal(calls, 1);
  for (let i = 0; i < 100; i++) p.noteOpen(refs);
  clock = 302000;
  t.mock.timers.tick(301000);
  await flushAsync();
  t.mock.timers.tick(0);
  await flushAsync();
  assert.equal(calls, 2, "50 overdue refs should produce one batch, not a re-arm storm");
  p.stop();
  clock += 600000;
  t.mock.timers.tick(600000);
  await flushAsync();
  assert.equal(calls, 2);
});

void test("rate-limited attempt reports its response remaining, not pre-dispatch headroom", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  await gh.account.lease();
  const resetAt = new Date(Date.now() + 3600000).toISOString();
  gh.github.budget.record("graphql", { remaining: 4000, resetAt });
  gh.respondWhen("PrIdentityFields", {
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.floor(Date.parse(resetAt) / 1000)),
    },
    body: { message: "API rate limit exceeded" },
  });
  const p = createPoller({
    account: gh.account,
    connectivity: gh.connectivity,
    budget: gh.github.budget,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "t0" }),
    fetchIdentitiesDetailed: (refs) =>
      gh.github.pullRequestIdentitiesDetailed(refs, PROVIDER_COLUMNS.github),
  });
  t.after(() => p.stop());
  const provider = createPrIdentityProvider({ poller: p, skips: p.skips, saved: () => null });
  const answer = await provider([probeRefA]);
  assert.equal(answer.remote.status, "rate-limited");
  assert.equal(gh.github.budget.snapshot("graphql").remaining, 0);
  assert.equal(answer.remote.remaining, 0);
});

void test("identityTier.invalidate forces GET /api/prs/identity to refetch stack membership within the 5-minute window", async (t) => {
  let clock = 10_000;
  let calls = 0;
  let currentStack: {
    number: number;
    size: number;
    position: number;
    baseRefName: string;
    layers: {
      number: number;
      position: number;
      title: string;
      state: "OPEN";
      isDraft: boolean;
      headRefName: string;
    }[];
  } | null = null;

  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "2026-11-22T00:00:00Z" }),
    fetchIdentitiesDetailed: async (batch) => {
      calls++;
      return {
        byKey: Object.fromEntries(
          batch.map((r) => [
            `o/r#${r.number}`,
            {
              kind: "ok",
              identity: {
                ...probeIdentity(`PR ${r.number}`),
                stack: currentStack,
              },
            },
          ]),
        ),
      };
    },
  });
  t.after(() => p.stop());

  const provider = createPrIdentityProvider({
    poller: p,
    skips: () => false,
    saved: () => null,
  });

  // Initial fetch: PR is not in a stack
  const first = await provider([probeRefA]);
  assert.equal(calls, 1);
  assert.equal(first.identities["o/r#1"]?.stack, null);

  // PR is added to a stack on GitHub 10s later (well within the 5-minute window)
  clock += 10_000;
  currentStack = {
    number: 42,
    size: 2,
    position: 1,
    baseRefName: "main",
    layers: [
      {
        number: 1,
        position: 1,
        title: "PR 1",
        state: "OPEN",
        isDraft: false,
        headRefName: "feat-1",
      },
      {
        number: 2,
        position: 2,
        title: "PR 2",
        state: "OPEN",
        isDraft: false,
        headRefName: "feat-2",
      },
    ],
  };

  // Explicit refresh invalidates identity for probeRefA
  p.identityTier.invalidate(probeRefA);
  const second = await provider([probeRefA]);
  assert.equal(calls, 2, "invalidated ref must refetch from GitHub immediately");
  assert.deepEqual(second.identities["o/r#1"]?.stack, currentStack);

  // Subsequent read without another invalidation serves the fresh cache (no extra fetch)
  clock += 1_000;
  const third = await provider([probeRefA]);
  assert.equal(calls, 2);
  assert.deepEqual(third.identities["o/r#1"]?.stack, currentStack);
});

void test("GET /api/prs/identity refetches when the status tier observes a newer stack membership", async (t) => {
  let clock = 10_000;
  let identityCalls = 0;
  const newStack = {
    number: 99,
    size: 2,
    position: 2,
    baseRefName: "main",
    layers: [
      {
        number: 10,
        position: 1,
        title: "Base",
        state: "OPEN" as const,
        isDraft: false,
        headRefName: "base",
      },
      {
        number: 1,
        position: 2,
        title: "Top",
        state: "OPEN" as const,
        isDraft: false,
        headRefName: "top",
      },
    ],
  };
  let identityStack: typeof newStack | null = null;
  let statusStack: {
    number: number;
    size: number;
    position: number;
    baseRefName: string;
  } | null = null;

  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    fetchStatus: async () => ({
      headOid: "A",
      updatedAt: "2026-11-22T00:01:00Z",
      stack: statusStack,
    }),
    fetchIdentitiesDetailed: async (batch) => {
      identityCalls++;
      return {
        byKey: Object.fromEntries(
          batch.map((r) => [
            `o/r#${r.number}`,
            {
              kind: "ok",
              identity: {
                ...probeIdentity(`PR ${r.number}`),
                stack: identityStack,
              },
            },
          ]),
        ),
      };
    },
  });
  t.after(() => p.stop());

  const provider = createPrIdentityProvider({
    poller: p,
    skips: () => false,
    saved: () => null,
  });

  // Initial identity observation: not in a stack
  const before = await provider([probeRefA]);
  assert.equal(identityCalls, 1);
  assert.equal(before.identities["o/r#1"]?.stack, null);

  // Status tier polls and discovers the PR is now in stack #99
  clock += 30_000;
  statusStack = { number: 99, size: 2, position: 2, baseRefName: "main" };
  identityStack = newStack;
  p.track(probeRefA, { headOid: "A", updatedAt: "2026-11-22T00:00:00Z" });
  await p.pollNow(probeRefA);

  // Client invalidates identityPrefix on the "stack" activity event and refetches
  const after = await provider([probeRefA]);
  assert.equal(identityCalls, 2, "status/identity stack divergence must trigger identity refetch");
  assert.deepEqual(after.identities["o/r#1"]?.stack, newStack);
});

void test("identityTier.invalidate arriving during an in-flight fetch is not swallowed by the stale flight", async (t) => {
  let clock = 10_000;
  let calls = 0;
  const firstFlight = Promise.withResolvers<void>();
  const freshStack = {
    number: 77,
    size: 2,
    position: 1,
    baseRefName: "main",
    layers: [
      {
        number: 1,
        position: 1,
        title: "PR 1",
        state: "OPEN" as const,
        isDraft: false,
        headRefName: "feat-1",
      },
    ],
  };

  const p = createPoller({
    account: signedInAccount,
    now: () => clock,
    fetchStatus: async () => ({ headOid: "A", updatedAt: "2026-11-22T00:00:00Z" }),
    fetchIdentitiesDetailed: async (batch) => {
      const callNum = ++calls;
      if (callNum === 1) {
        await firstFlight.promise;
      }
      return {
        byKey: Object.fromEntries(
          batch.map((r) => [
            `o/r#${r.number}`,
            {
              kind: "ok",
              identity: {
                ...probeIdentity(`PR ${r.number}`),
                stack: callNum === 1 ? null : freshStack,
              },
            },
          ]),
        ),
      };
    },
  });
  t.after(() => p.stop());

  const provider = createPrIdentityProvider({ poller: p, skips: () => false, saved: () => null });

  // Flight 1 starts (will return stale stack: null)
  const initialPromise = provider([probeRefA]);
  assert.equal(calls, 1);

  // While flight 1 is still in-flight, POST /refresh invalidates probeRefA
  p.identityTier.invalidate(probeRefA);
  const refreshPromise = p.identityTier.ensure([probeRefA], "refresh");

  // Flight 1 finishes with stale stack: null; refreshPromise must NOT swallow the invalidation
  clock += 100;
  firstFlight.resolve();
  await Promise.all([initialPromise, refreshPromise]);

  assert.equal(calls, 2, "refresh must re-fetch after the pre-invalidation flight settles");
  const final = await provider([probeRefA]);
  assert.deepEqual(final.identities["o/r#1"]?.stack, freshStack);
});

void test("each requested spelling of a PR gets its identity and its inaccessible entry", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "PrIdentityFields",
    `!partial:${JSON.stringify({
      data: {
        p0: identityNode("Available PR"),
        p1: { pullRequest: null },
        rateLimit: { cost: 1, remaining: 4990, resetAt: "2026-09-03T01:00:00Z" },
      },
      errors: [{ type: "NOT_FOUND", path: ["p1", "pullRequest"], message: "Could not resolve" }],
    })}`,
  );
  const base = await startTestServer(t, gh);
  const locator = loc("octo/purr#1");
  const missing = loc("octo/purr#2");
  // PR #2 by its locator and by a text reference in another case: both are inaccessible.
  const payload = await json<PrIdentitiesPayload>(
    await fetch(
      `${url(base, ["octo/purr#1", "octo/purr#2"])}&refs=${encodeURIComponent("Octo/Purr#2")}`,
    ),
  );
  assert.equal(payload.identities[locator]?.title, "Available PR");
  assert.deepEqual(payload.inaccessible, [missing, "Octo/Purr#2"]);
});
