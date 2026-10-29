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

import type { PrIdentitiesPayload } from "@purr/api-types";

import * as connectivity from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const HEALTHY = { remaining: 4998, resetAt: "2026-09-03T01:00:00Z" };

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
      rateLimit: { cost: 1, remaining, resetAt: "2026-09-03T01:00:00Z" },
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

const url = (base: string, keys: string[]): string =>
  `${base}/api/prs/identity?prs=${encodeURIComponent(keys.join(","))}`;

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
      p0: identityNode("Add widgets to the settings modal"),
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

  assert.equal(payload.remote.status, "ok");
  const first = payload.identities["octo/purr#7"];
  const second = payload.identities["octo/widgets#3"];
  assert.equal(first?.title, "Add widgets to the settings modal");
  assert.equal(first?.author, "alice");
  assert.equal(first?.authorIsBot, false);
  assert.equal(first?.state, "OPEN");
  assert.equal(first?.headRefName, "feat/widgets");
  assert.equal(first?.baseRefName, "main");
  assert.equal(first?.updatedAt, "2026-09-02T10:00:00Z");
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
  gh.github.budget.record("graphql", { remaining: 200, resetAt: "2026-09-03T01:00:00.000Z" });
  // No canned response at all: a spawn here is a bug, not an unlucky race.

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.ok(payload.remote.nextAttemptAt);
  delete payload.remote.nextAttemptAt;
  assert.deepEqual(payload.remote, {
    status: "budget",
    resetAt: "2026-09-03T01:00:00.000Z",
    remaining: 200,
  });
  assert.equal(identityRequests(gh).length, 0, "the gate must refuse BEFORE any gh call");
  assert.deepEqual(Object.keys(payload.identities), ["octo/purr#7"]);
  assert.deepEqual(payload.identities["octo/purr#7"]?.title, "A title from the last session build");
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
  assert.deepEqual(Object.keys(payload.identities), ["octo/purr#7"]);
  assert.equal(payload.identities["octo/purr#7"]?.title, "Add widgets to the settings modal");
});

/* ------------------------------------------------------------- 25: offline */

void test("offline answers 'offline' with the saved titles of every previously-opened tab", async (t) => {
  const stateDir = useTempStateDir(t);
  writeSavedState(stateDir, "octo/purr", 7, "Add widgets to the settings modal");
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen("PrIdentityFields", { reject: "network" });

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.equal(payload.remote.status, "offline");
  const saved = payload.identities["octo/purr#7"];
  assert.equal(saved?.title, "Add widgets to the settings modal");
  assert.deepEqual(
    Object.keys(saved ?? {}).toSorted(),
    ["asOf", "title"],
    "a saved state file knows the title and NOTHING else — no invented author/state",
  );
  assert.ok(!Number.isNaN(Date.parse(saved?.asOf ?? "")), "asOf is the state file's own mtime");
  assert.equal(
    payload.identities["octo/widgets#3"],
    undefined,
    "a PR never opened before has no fallback to serve",
  );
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

void test("recovering a partial body reports GitHub as REACHABLE again", async (t) => {
  useTempStateDir(t);
  // Start from a genuinely offline verdict, the way a failed call leaves it…
  connectivity.reportGitHubFailure(
    new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"),
  );
  assert.equal(connectivity.isOnline(), false, "precondition: purr believes it is offline");
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen(
    "PrIdentityFields",
    `!partial:${JSON.stringify({
      data: {
        p0: identityNode("Add widgets to the settings modal"),
        p1: { pullRequest: null },
        rateLimit: { cost: 1, remaining: 4996, resetAt: "2026-09-03T01:00:00Z" },
      },
      errors: [{ type: "NOT_FOUND", path: ["p1", "pullRequest"], message: "Could not resolve" }],
    })}`,
  );

  const base = await startTestServer(t, gh);
  const payload = await json<PrIdentitiesPayload>(
    await fetch(url(base, ["octo/purr#7", "octo/widgets#3"])),
  );
  assert.equal(payload.remote.status, "ok");
  assert.equal(
    connectivity.isOnline(),
    true,
    "gh exited non-zero, but GitHub ANSWERED — the offline verdict must be corrected, or the whole UI stays in offline mode because one tab points at a deleted PR",
  );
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
  const response = await fetch(url(base, ["not-a-valid-key"]));
  assert.equal(response.status, 400);
});

void test("70 keys are capped at 64 aliases, and duplicates collapse", async (t) => {
  useTempStateDir(t);
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
  });
  withHealthyBudget(t, gh);
  gh.respondWhen("PrIdentityFields", identityResponse({ p0: identityNode("A") }));
  gh.respondWhen("PrIdentityFields", identityResponse({ p0: identityNode("A") }));

  const base = await startTestServer(t, gh);
  const keys = Array.from({ length: 70 }, (_, i) => `octo/purr#${i + 1}`);
  assert.equal((await fetch(url(base, keys))).status, 200);
  const capped = queryOf(identityRequests(gh)[0]);
  const aliasCount = capped.match(/\bp\d+: repository\(/g)?.length ?? 0;
  assert.equal(aliasCount, 64, "70 requested keys, capped to MAX_PR_KEYS aliases");
  assert.ok(capped.includes("pullRequest(number:64)"), "the 64th key is the last one sent");
  assert.ok(!capped.includes("pullRequest(number:65)"), "keys past the cap are dropped");

  const repeated = Array.from({ length: 5 }, () => "octo/gadgets#9");
  assert.equal((await fetch(url(base, repeated))).status, 200);
  const deduped = queryOf(identityRequests(gh)[1]);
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
  const response = await fetch(`${base}/api/prs/identity?prs=octo%2Fpurr%237`, {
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
  const gh = fakeGitHub(t, {
    defaultDeny: true,
    connectivity: connectivity.defaultConnectivity,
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
  assert.equal(online.identities["octo/purr#7"]?.stack?.number, 131);
  assert.equal(online.identities["octo/purr#7"]?.stack?.layers[0]?.number, 7);

  // The offline floor (a saved review-state file) knows only title/asOf —
  // §9's rule that a source that doesn't know reports absent, not null. A
  // FRESH server (its own 30s identity cache, `src/prIdentity.ts`) so this
  // second call actually reaches `gh` instead of replaying the cached "ok"
  // above for the same key.
  gh.respondWhen("PrIdentityFields", { reject: "network" });
  const offlineBase = await startTestServer(t, gh);
  const offline = await json<PrIdentitiesPayload>(await fetch(url(offlineBase, ["octo/purr#7"])));
  assert.equal(offline.remote.status, "offline");
  assert.equal("stack" in (offline.identities["octo/purr#7"] ?? {}), false);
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

  await gh.account.useGh();
  const signedIn = await json<PrIdentitiesPayload>(await fetch(url(base, ["octo/purr#7"])));
  assert.equal(signedIn.remote.status, "ok", "the signed-out answer must not outlive sign-in");
  assert.equal(signedIn.identities["octo/purr#7"]?.stack?.number, 314);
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

  gh.account.switchTo("token_bob", { id: "U_bob", login: "bob" });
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
