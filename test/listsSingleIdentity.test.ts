// One identity sees no list or court change (PR 5, Task A1; spec §12). Recorded on the base
// (`feat/identity-followups-poller`, `c52c37ca`) before the "you" set and the merged browse
// exist, and run unchanged by every later task. With one identity, or a second that needs
// sign-in:
//   - `GET /api/auth` carries today's keys, with no `you`;
//   - the since-review baseline is the viewer's own review even when the newest review is
//     another login's, and one query reads it (no per-login query);
//   - a blocked self-review submit re-checks the viewer once and keeps `session.viewerLogin`;
//   - `GET /api/prs/browse` answers today's keys with no `as`, `via`, `sources` or
//     `totalExact`, sends one search as the default, and ignores `?identities=`;
//   - `GET …/acting?via=a&via=b` sends no routing read and binds the default;
//   - `POST /api/auth/identities/load` does not exist (404) with one identity, and reads no
//     credential.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  asHubot,
  eventually,
  hubot,
  reviewReadAnswer,
  startSingleIdentity,
} from "./helpers/multiAccountServer.ts";
import { sessionsOf } from "../src/server.ts";
import type { SingleIdentity } from "./helpers/multiAccountServer.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";

/** hubot as the wire names it: by its identity key. */
const HUBOT_KEY = "github:github.com:U_hubot";

/** Stores hubot through purr's app with no keychain entry, and loads it: it needs sign-in. */
const addHubotNeedingSignIn = async (s: SingleIdentity): Promise<void> => {
  const saved = s.gh.account.settings.get();
  s.gh.account.settings.set({
    ...saved,
    identities: [
      ...(saved.identities ?? []),
      {
        userId: hubot.userId,
        login: hubot.login,
        source: "app",
        confirmed: true,
        addedAt: new Date(0).toISOString(),
        color: "teal",
      },
    ],
  });
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-out");
  assert.equal(s.identities.canActNow(hubot.userId, "not-signed-out"), false);
};

/** Adds the second identity when the case runs with one; a no-op with one identity. */
type AddSecond = () => Promise<void>;

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? { ...value } : {};

const getJson = async (url: string): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(url);
  const text = await res.text();
  try {
    return { status: res.status, body: asRecord(JSON.parse(text)) };
  } catch {
    return { status: res.status, body: { text } };
  }
};

const queryOf = (request: FakeRecordedRequest): string =>
  typeof asRecord(request.body).query === "string" ? String(asRecord(request.body).query) : "";

const totalSecretReads = (s: SingleIdentity): number =>
  Object.values(s.gh.account.secretReads()).reduce((sum, count) => sum + count, 0);

const searchRequests = (s: SingleIdentity): FakeRecordedRequest[] =>
  s.gh.requests().filter((request) => queryOf(request).includes("search(query:$q"));

const originOf = (s: SingleIdentity): string => new URL(s.pr).origin;

const searchAnswer = JSON.stringify({
  data: {
    search: {
      issueCount: 1,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          __typename: "PullRequest",
          number: 1,
          title: "PR 1",
          repository: { nameWithOwner: "octo/smoke" },
          commits: { nodes: [] },
        },
      ],
    },
    rateLimit: { cost: 1, remaining: 4900, resetAt: "2026-09-02T01:00:00Z" },
  },
});

// ---- the cases, each on its own server ------------------------------------------------

const authKeysCase = async (s: SingleIdentity, addSecond: AddSecond | null): Promise<void> => {
  await addSecond?.();
  const auth = await getJson(`${originOf(s)}/api/auth`);
  assert.equal(auth.status, 200);
  const expectedKeys = [
    ...(addSecond ? ["anyCanAct"] : []),
    "appAvailable",
    "capabilities",
    "confirmed",
    "credentialStorage",
    "device",
    "host",
    "identities",
    "login",
    "reason",
    "revision",
    "source",
    "state",
    "webOrigin",
    ...(addSecond ? ["subjects", "you"] : []),
  ].toSorted();
  assert.deepEqual(Object.keys(auth.body).toSorted(), expectedKeys);
  if (addSecond) {
    assert.equal(auth.body.anyCanAct, true);
    assert.deepEqual(auth.body.you, ["octocat", "hubot"]);
  } else {
    assert.ok(!("anyCanAct" in auth.body), "one stored identity carries no anyCanAct");
    assert.ok(!("you" in auth.body), "one stored identity carries no you set");
  }
  assert.equal(auth.body.login, "octocat");
  const identities = Array.isArray(auth.body.identities) ? auth.body.identities : [];
  assert.equal(identities.length, addSecond ? 2 : 1);
  for (const identity of identities) {
    assert.deepEqual(Object.keys(asRecord(identity)).toSorted(), [
      "color",
      "confirmed",
      "identityKey",
      "label",
      "login",
      "source",
      "status",
    ]);
  }
};

/** The newest review is another login's, newer than the viewer's own review at the base. */
const baselineCase = async (s: SingleIdentity, addSecond: AddSecond | null): Promise<void> => {
  await addSecond?.();
  s.gh.respondWhen(
    "viewerDidAuthor",
    JSON.stringify({
      data: {
        viewer: { login: "author" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  state: "APPROVED",
                  submittedAt: "2026-09-01T00:01:00Z",
                  viewerDidAuthor: true,
                  commit: { oid: s.base.oid },
                },
                {
                  state: "COMMENTED",
                  submittedAt: "2026-09-01T00:05:00Z",
                  viewerDidAuthor: false,
                  commit: { oid: s.head.oid },
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );
  const session = await getJson(`${s.pr}/session`);
  assert.equal(session.status, 200);
  const lastReview = asRecord(session.body.lastReview);
  assert.deepEqual(Object.keys(lastReview).toSorted(), [
    "anchor",
    "baseChanged",
    "baseline",
    "reviewedOid",
    "reviewedShort",
    "state",
    "status",
    "submittedAt",
  ]);
  assert.equal(lastReview.reviewedOid, s.base.oid, "the viewer's own review is the baseline");
  assert.equal(lastReview.state, "APPROVED");
  assert.equal(session.body.viewerLogin, "author");
  await s.gh.idle();
  const reads = s.gh.requests().filter((request) => queryOf(request).includes("viewerDidAuthor"));
  assert.equal(reads.length, 1, "one query reads the reviews");
  assert.ok(!queryOf(reads[0]!).includes("$login"), "the read names no login");
  assert.ok(
    !s.gh.requests().some((request) => queryOf(request).includes("author:$login")),
    "a per-login review query was sent",
  );
};

/** A blocked self-review: GitHub says the viewer is the author. */
const blockedSubmitCase = async (s: SingleIdentity, addSecond: AddSecond | null): Promise<void> => {
  const opened = await getJson(`${s.pr}/session`);
  assert.equal(opened.body.viewerLogin, "author");
  // Stored after the session is built: the second identity changes neither its viewer nor the
  // re-check the block makes. Storing it changes "you", so the baseline is read again: GitHub
  // keeps naming the same viewer ("author", the fake otherwise names the asker's login once two
  // identities are stored), which purr, with two stored, adopts as the identity's login.
  if (addSecond) {
    s.gh.respondAlways("viewer{login}", reviewReadAnswer("author"));
    await addSecond();
    await eventually(
      () => s.gh.account.identities()[0]?.login === "author",
      "the re-read adopted the viewer's login",
    );
    await eventually(
      () => sessionsOf(s.server)?.peekEntry(s.ref)?.viewerRefresh === undefined,
      "the re-read settled",
    );
  }
  await s.gh.idle();
  const seen = s.gh.requests().length;
  const res = await fetch(`${s.pr}/review/submit`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify({ event: "APPROVE", body: "x" }),
  });
  assert.equal(res.status, 400);
  assert.deepEqual(asRecord(await res.json()), {
    error: "GitHub does not allow approving your own pull request. Leave a comment review instead.",
  });
  await s.gh.idle();
  assert.deepEqual(
    s.gh
      .requests()
      .slice(seen)
      .map(
        (request) => `${queryOf(request).replace(/\s+/g, " ")} as ${request.login ?? "unverified"}`,
      ),
    [
      `query { viewer { id login } rateLimit { cost remaining resetAt } } as ${addSecond ? "author" : "octocat"}`,
    ],
  );
  const after = await getJson(`${s.pr}/session`);
  assert.equal(after.body.viewerLogin, "author", "session.viewerLogin changed");
};

const browseKeysCase = async (s: SingleIdentity, addSecond: AddSecond | null): Promise<void> => {
  await addSecond?.();
  s.gh.respondAlways("search(query:$q", searchAnswer);
  const page = await getJson(`${originOf(s)}/api/prs/browse?filter=involves`);
  assert.equal(page.status, 200);
  // Several stored identities: the answer lists every one of them in `sources`.
  assert.deepEqual(
    Object.keys(page.body).toSorted(),
    addSecond
      ? ["remote", "rows", "sources", "total", "viewer"]
      : ["remote", "rows", "total", "viewer"],
  );
  assert.ok(!("as" in page.body));
  assert.equal("sources" in page.body, addSecond !== null);
  const rows = Array.isArray(page.body.rows) ? page.body.rows : [];
  assert.equal(rows.length, 1);
  for (const row of rows) {
    // With several stored identities each row names the one that read it.
    if (addSecond === null) {
      assert.ok(!("as" in asRecord(row)) && !("via" in asRecord(row)), "a row carries an identity");
    }
  }
  // GitHub has more: the page carries its cursor, and nothing else is added.
  s.gh.respondAlways(
    "search(query:$q",
    searchAnswer.replace(
      '"hasNextPage":false,"endCursor":null',
      '"hasNextPage":true,"endCursor":"CURSOR_1"',
    ),
  );
  const more = await getJson(`${originOf(s)}/api/prs/browse?filter=author`);
  assert.deepEqual(
    Object.keys(more.body).toSorted(),
    addSecond
      ? ["cursor", "remote", "rows", "sources", "total", "totalExact", "viewer"]
      : ["cursor", "remote", "rows", "total", "viewer"],
  );
};

const browseSearchCase = async (s: SingleIdentity, addSecond: AddSecond | null): Promise<void> => {
  await addSecond?.();
  s.gh.respondAlways("search(query:$q", searchAnswer);
  const plain = await getJson(`${originOf(s)}/api/prs/browse?filter=involves`);
  await s.gh.idle();
  const searches = searchRequests(s);
  assert.equal(searches.length, 1, "one load sends one search");
  assert.equal(searches[0]?.login, "octocat");
  const reads = totalSecretReads(s);
  const named = await getJson(
    `${originOf(s)}/api/prs/browse?filter=involves&identities=${encodeURIComponent(HUBOT_KEY)}`,
  );
  await s.gh.idle();
  assert.deepEqual(named.body, plain.body, "?identities= changed the answer");
  assert.equal(totalSecretReads(s), reads, "?identities= read a credential");
  assert.ok(
    searchRequests(s).every((request) => request.login === "octocat"),
    "a search was sent as another identity",
  );
};

const routingCase = async (s: SingleIdentity, addSecond: AddSecond | null): Promise<void> => {
  await addSecond?.();
  const reads = totalSecretReads(s);
  const acting = await getJson(
    `${s.pr}/acting?via=${encodeURIComponent(HUBOT_KEY)}&via=${encodeURIComponent("github:github.com:U_other")}`,
  );
  assert.equal(acting.status, 200);
  assert.deepEqual(Object.keys(acting.body).toSorted(), [
    "choices",
    "color",
    "identityKey",
    "label",
    "login",
    "notice",
    "revision",
    "scopes",
  ]);
  assert.equal(acting.body.identityKey, "github:github.com:U_octocat");
  assert.deepEqual(acting.body.choices, []);
  await s.gh.idle();
  for (const request of s.gh.requests()) {
    const text = queryOf(request);
    assert.ok(!text.includes("PurrPullRequestRouting"), "a routing read was sent");
    assert.ok(!text.includes("PurrRepoPermission"), "a permission read was sent");
  }
  assert.equal(totalSecretReads(s), reads, "a credential was read");
  assert.deepEqual(s.choicesCalls, [], "the remembered choices were used");
};

const loadCase = async (s: SingleIdentity, addSecond: AddSecond | null): Promise<void> => {
  await addSecond?.();
  const reads = totalSecretReads(s);
  // With a second stored identity Load exists (it may be the only one to load); hubot is
  // already loaded, so loading it again reads nothing.
  const res = await fetch(`${originOf(s)}/api/auth/identities/load`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify(addSecond ? { identityKey: HUBOT_KEY } : {}),
  });
  assert.equal(res.status, addSecond ? 200 : 404, await res.clone().text());
  await s.gh.idle();
  assert.equal(totalSecretReads(s), reads, "a credential was read");
};

const CASES: [string, (s: SingleIdentity, addSecond: AddSecond | null) => Promise<void>][] = [
  ["auth", authKeysCase],
  ["baseline", baselineCase],
  ["blocked-submit", blockedSubmitCase],
  ["browse-keys", browseKeysCase],
  ["browse-search", browseSearchCase],
  ["routing", routingCase],
  ["load", loadCase],
];

void test("one identity: GET /api/auth has exactly today's keys (no you)", async (t) => {
  await authKeysCase(await startSingleIdentity(t, "purr-lists-single-auth-"), null);
});

void test("one identity: a PR whose newest review is by another login keeps the viewer's own review as the baseline, and the request log has one reviews query", async (t) => {
  await baselineCase(await startSingleIdentity(t, "purr-lists-single-baseline-"), null);
});

void test("one identity: a blocked self-review submit sends today's request log and keeps session.viewerLogin", async (t) => {
  await blockedSubmitCase(await startSingleIdentity(t, "purr-lists-single-submit-"), null);
});

void test("one identity: GET /api/prs/browse answers exactly rows, total, viewer, remote (and cursor when GitHub has more); no row has as or via; no sources or totalExact", async (t) => {
  await browseKeysCase(await startSingleIdentity(t, "purr-lists-single-keys-"), null);
});

void test("one identity: one browse load sends exactly one GraphQL search as octocat; ?identities=hubot changes nothing", async (t) => {
  await browseSearchCase(await startSingleIdentity(t, "purr-lists-single-search-"), null);
});

void test("one identity: GET acting?via=a&via=b sends no routing read and binds the default", async (t) => {
  await routingCase(await startSingleIdentity(t, "purr-lists-single-routing-"), null);
});

void test("one identity: POST /api/auth/identities/load answers 404 and reads no credential", async (t) => {
  await loadCase(await startSingleIdentity(t, "purr-lists-single-load-"), null);
});

void test("a second identity that needs sign-in: every case above holds", async (t) => {
  for (const [name, run] of CASES) {
    const s = await startSingleIdentity(t, `purr-lists-single-hubot-${name}-`);
    await run(s, () => addHubotNeedingSignIn(s));
  }
});
