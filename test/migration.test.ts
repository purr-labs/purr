// Migration of pre-native-reviews local drafts into a GitHub pending review:
// runs on session open, succeeds by clearing the legacy keys, and keeps them
// (without failing the open) when GitHub is unreachable.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { migrateLocalDrafts } from "../src/review.ts";
import type { GitHubSession } from "../src/review.ts";
import { load, legacyLocalDrafts, clearLegacyLocalDrafts, stateDir } from "../src/state.ts";
import type { ReviewState } from "../src/state.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { testLedger } from "./helpers/ledger.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";

const withStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-migrate-");
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previous;
  });
  return dir;
};

/** A state file exactly as an older purr would have written it. */
const LEGACY_STATE = {
  approved: { "src/a.ts": ["blob1"] },
  collapsed: ["src/b.ts"],
  drafts: [
    { id: "d1", path: "src/a.ts", line: 3, side: "RIGHT", body: "first draft" },
    { id: "d2", path: "src/b.ts", line: 8, side: "LEFT", body: "second draft" },
  ],
  reviewBody: "overall body",
};

const writeLegacyState = (): void => {
  writeFileSync(join(stateDir(), "octo__widgets__7.json"), JSON.stringify(LEGACY_STATE));
};

const sessionFor = (state: ReviewState, fake?: FakeGitHub): GitHubSession => {
  const scope = createDisposerScope();
  const account = fake?.account ?? fakeAccount();
  return {
    snapshotId: "snapshot-test",
    repo: "octo/widgets",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "PR_node", number: 7 } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    head: "head-sha",
    base: "base-sha",
    state,
    ledger: testLedger(state, { repo: "octo/widgets", number: 7 }),
    dir: "/nowhere",
    owner: { scope, account },
    account,
    ...(fake
      ? {
          deps: {
            github: fake.github,
            connectivity: fake.connectivity,
            youLogins: () => undefined,
            capabilities: PROVIDER_COLUMNS.github,
          },
        }
      : {}),
  };
};

void test("legacyLocalDrafts surfaces old draft keys and clearLegacyLocalDrafts removes them", (t) => {
  withStateDir(t);
  writeLegacyState();
  const state = load("octo/widgets", 7, "github.com");
  const legacy = legacyLocalDrafts(state);
  assert.ok(legacy);
  assert.equal(legacy.drafts.length, 2);
  assert.equal(legacy.reviewBody, "overall body");
  clearLegacyLocalDrafts(state);
  assert.equal(legacyLocalDrafts(state), null);
  assert.ok(!JSON.stringify(state).includes("drafts"), "cleared state serializes without drafts");
});

void test("legacyLocalDrafts is null for a state file with nothing to migrate", (t) => {
  withStateDir(t);
  assert.equal(legacyLocalDrafts(load("octo/widgets", 7, "github.com")), null);
});

void test("migration posts body + all drafts in ONE atomic mutation when no pending review exists", async (t) => {
  const dir = withStateDir(t);
  writeLegacyState();
  const gh = fakeGitHub(t);
  gh.respond(
    // getPendingReview → none yet
    JSON.stringify({
      data: { repository: { pullRequest: { id: "PR_node", reviews: { nodes: [] } } } },
    }),
    // one atomic addPullRequestReview carrying body + threads
    JSON.stringify({
      data: {
        addPullRequestReview: { pullRequestReview: { id: "PRR_mig", body: "overall body" } },
      },
    }),
  );

  const state = load("octo/widgets", 7, "github.com");
  await migrateLocalDrafts(sessionFor(state, gh));

  const reqs = gh.requests();
  assert.equal(reqs.length, 2, "pending lookup + ONE atomic creation — nothing can half-post");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const request = reqs[1]!.body as { query: string; variables: Record<string, unknown> };
  assert.match(request.query, /addPullRequestReview\(input:\s*\$input\)/);
  // The saved review body rides along at creation — a review created without
  // one can never take a body later (GitHub quirk) — and every draft keeps
  // its exact anchor, side included.
  assert.deepEqual(request.variables, {
    input: {
      pullRequestId: "PR_node",
      body: "overall body",
      threads: [
        { path: "src/a.ts", line: 3, side: "RIGHT", body: "first draft" },
        { path: "src/b.ts", line: 8, side: "LEFT", body: "second draft" },
      ],
    },
  });

  // The legacy keys are gone from memory AND from the persisted file…
  assert.equal(legacyLocalDrafts(state), null);
  const persisted = JSON.parse(readFileSync(join(dir, "octo__widgets__7.json"), "utf8"));
  assert.equal("drafts" in persisted, false);
  assert.equal("reviewBody" in persisted, false);
  // Retired blob approvals are dropped on the same save (spec §3.5)…
  assert.equal("approved" in persisted, false);
  // …while the rest of the state is untouched.
  assert.deepEqual(persisted.collapsed, ["src/b.ts"]);
});

void test("two sessions of one PR migrate its drafts once", async (t) => {
  withStateDir(t);
  writeLegacyState();
  const gh = fakeGitHub(t);
  const none = JSON.stringify({
    data: { repository: { pullRequest: { id: "PR_node", reviews: { nodes: [] } } } },
  });
  gh.respondAlways("reviews(states:[PENDING]", none);
  gh.respondAlways(
    "addPullRequestReview(",
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_mig", body: "" } } },
    }),
  );
  // The first session's pending-review lookup is held.
  const held = gh.respondWhenGated("reviews(states:[PENDING]", none);
  const state = load("octo/widgets", 7, "github.com");
  const first = sessionFor(state, gh);
  // Another session of the same PR: same ledger and state, another session object.
  const second: GitHubSession = { ...first, snapshotId: "snapshot-other" };

  const firstMigration = migrateLocalDrafts(first);
  await held.reached();
  const secondMigration = migrateLocalDrafts(second);
  held.release();
  await Promise.all([firstMigration, secondMigration]);

  const creations = gh
    .requests()
    .filter((r) => JSON.stringify(r.body ?? "").includes("addPullRequestReview("));
  assert.equal(creations.length, 1, "the drafts went up once");
  assert.equal(legacyLocalDrafts(state), null);
});

const mutationsOf = (f: FakeGitHub) =>
  f.requests().filter((r) => /\bmutation\b/.test(JSON.stringify(r.body ?? "")));

void test("a superseded queued migration on an unconfirmed account does not hold a later open of the PR", async (t) => {
  withStateDir(t);
  writeLegacyState();
  const gh = fakeGitHub(t, {
    others: [{ userId: "U_hubot", login: "hubot" }],
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat"), ghIdentity("hubot", { confirmed: false })],
    }),
  });
  const healthy = fakeGitHub(t, { login: "monalisa" });
  await Promise.all([gh.account.ready, healthy.account.ready]);
  const none = JSON.stringify({
    data: { repository: { pullRequest: { id: "PR_node", reviews: { nodes: [] } } } },
  });
  gh.respondAlways("reviews(states:[PENDING]", none);
  healthy.respondAlways("reviews(states:[PENDING]", none);
  healthy.respondAlways(
    "addPullRequestReview(",
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_mig", body: "" } } },
    }),
  );
  const held = gh.respondWhenGated("reviews(states:[PENDING]", none);
  const state = load("octo/widgets", 7, "github.com");
  const first = sessionFor(state, gh);
  let bound = true;
  first.deps = { ...first.deps!, stillBound: () => bound };
  // A second open as the same identity queues behind the first.
  const queued: GitHubSession = { ...first, snapshotId: "snapshot-queued" };
  const later: GitHubSession = {
    ...first,
    snapshotId: "snapshot-later",
    account: healthy.account,
    owner: { scope: healthy.scope, account: healthy.account },
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      github: healthy.github,
      connectivity: healthy.connectivity,
      youLogins: () => undefined,
      stillBound: () => true,
    },
  };

  const firstMigration = migrateLocalDrafts(first);
  await held.reached();
  const queuedMigration = migrateLocalDrafts(queued);
  // The account now serves an identity nobody has confirmed, and the PR is rebound away.
  await gh.account.activateIdentity("U_hubot");
  assert.equal(gh.account.confirmed(), false);
  bound = false;
  const laterMigration = migrateLocalDrafts(later);
  held.release();

  const outcome = await Promise.race([
    Promise.all([firstMigration, queuedMigration, laterMigration]).then(() => "done"),
    new Promise((resolve) => setTimeout(resolve, 500, "waiting")),
  ]);
  assert.equal(outcome, "done", "no open waits for an unrelated identity's confirmation");
  assert.equal(gh.account.confirmed(), false);
  assert.equal(mutationsOf(gh).length, 0, "the superseded identity posts nothing");
  assert.equal(mutationsOf(healthy).length, 1, "the later open migrates the drafts");
  assert.equal(legacyLocalDrafts(state), null);
});

void test("migration joins an existing pending review instead of creating a second", async (t) => {
  withStateDir(t);
  writeLegacyState();
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_node", reviews: { nodes: [{ id: "PRR_live", body: "" }] } },
        },
      },
    }),
    // The saved reviewBody is carried onto the existing pending review FIRST…
    "{}",
    // …then the two draft threads join it.
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T1" } } } }),
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T2" } } } }),
  );
  const state = load("octo/widgets", 7, "github.com");
  await migrateLocalDrafts(sessionFor(state, gh));
  const reqs = gh.requests();
  assert.equal(reqs.length, 4, "no addPullRequestReview call");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const updateReq = reqs[1]!.body as { query: string; variables: Record<string, unknown> };
  assert.match(updateReq.query, /updatePullRequestReview\(/);
  assert.deepEqual(updateReq.variables, { reviewId: "PRR_live", body: "overall body" });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const threadReq = reqs[2]!.body as { variables: { reviewId: string } };
  assert.equal(threadReq.variables.reviewId, "PRR_live");
  assert.equal(legacyLocalDrafts(state), null, "migration completed");
});

void test("a body-edit failure on an existing pending review is non-fatal — the drafts still migrate", async (t) => {
  withStateDir(t);
  writeLegacyState();
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_node", reviews: { nodes: [{ id: "PRR_live", body: "" }] } },
        },
      },
    }),
    // GitHub's quirk: a bodyless pending review permanently rejects body edits.
    "!error:Could not edit a review with a missing body",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T1" } } } }),
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T2" } } } }),
  );
  const state = load("octo/widgets", 7, "github.com");
  await migrateLocalDrafts(sessionFor(state, gh));
  assert.equal(gh.requests().length, 4, "the threads were still added");
  assert.equal(legacyLocalDrafts(state), null, "the drafts migrated despite the body failure");
});

void test("a failed atomic creation posts nothing and keeps every draft — retry-safe", async (t) => {
  const dir = withStateDir(t);
  writeLegacyState();
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: { repository: { pullRequest: { id: "PR_node", reviews: { nodes: [] } } } },
    }),
    // The single atomic mutation fails: GitHub created nothing.
    "!error",
  );

  const state = load("octo/widgets", 7, "github.com");
  await migrateLocalDrafts(sessionFor(state, gh)); // must not reject

  assert.equal(gh.requests().length, 2, "nothing after the failed atomic call");
  assert.equal(legacyLocalDrafts(state)?.drafts.length, 2, "all drafts kept");
  const persisted = JSON.parse(readFileSync(join(dir, "octo__widgets__7.json"), "utf8"));
  assert.equal(persisted.drafts.length, 2);
});

void test("a mid-loop failure while joining an existing review keeps ONLY the unposted drafts", async (t) => {
  const dir = withStateDir(t);
  writeLegacyState();
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_node", reviews: { nodes: [{ id: "PRR_live", body: "" }] } },
        },
      },
    }),
    // body carry ok
    "{}",
    // first draft posts…
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "T1" } } } }),
    // …second one fails mid-loop.
    "!error",
  );

  const state = load("octo/widgets", 7, "github.com");
  await migrateLocalDrafts(sessionFor(state, gh)); // must not reject

  // The posted draft was cleared (and persisted) BEFORE the failure, so a
  // retry re-posts only the second draft — no duplicates on GitHub.
  const remaining = legacyLocalDrafts(state);
  assert.deepEqual(
    remaining?.drafts.map((draft) => draft.body),
    ["second draft"],
  );
  const persisted = JSON.parse(readFileSync(join(dir, "octo__widgets__7.json"), "utf8"));
  assert.deepEqual(
    persisted.drafts.map((draft: { body: string }) => draft.body),
    ["second draft"],
  );
});

void test("a GitHub failure keeps the local drafts and does not throw", async (t) => {
  const dir = withStateDir(t);
  writeLegacyState();
  const gh = fakeGitHub(t);
  gh.respond("!error");

  const state = load("octo/widgets", 7, "github.com");
  await migrateLocalDrafts(sessionFor(state, gh)); // must not reject

  assert.ok(legacyLocalDrafts(state), "drafts survive for the next open");
  const persisted = JSON.parse(readFileSync(join(dir, "octo__widgets__7.json"), "utf8"));
  assert.equal(persisted.drafts.length, 2, "the state file still carries them");
  assert.equal(gh.requests().length, 1, "migration stopped at the first failure");
});

void test("a session with no legacy drafts never touches gh", async (t) => {
  withStateDir(t);
  const gh = fakeGitHub(t);
  const state = load("octo/widgets", 7, "github.com");
  await migrateLocalDrafts(sessionFor(state, gh));
  assert.deepEqual(gh.requests(), []);
});

void test("an account change during a body-only migration keeps the saved review body", async (t) => {
  withStateDir(t);
  writeFileSync(
    join(stateDir(), "octo__widgets__7.json"),
    JSON.stringify({ drafts: [], reviewBody: "A body" }),
  );
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const gate = gh.respondWhenGated(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { id: "PR_node", reviews: { nodes: [{ id: "REVIEW_A", body: "x" }] } },
        },
      },
    }),
  );
  const state = load("octo/widgets", 7, "github.com");
  const migrating = migrateLocalDrafts(sessionFor(state, gh));
  await gate.reached();
  await gh.account.switchUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60_001);
  await gh.account.lease();
  gate.release();
  await migrating;

  const writes = gh
    .requests()
    .filter((r) => /updatePullRequestReview|addPullRequestReview/.test(JSON.stringify(r.body)));
  assert.equal(writes.length, 0, "nothing is written after the account changed");
  assert.equal(legacyLocalDrafts(state)?.reviewBody, "A body", "the saved body stays in memory");
  assert.equal(
    legacyLocalDrafts(load("octo/widgets", 7, "github.com"))?.reviewBody,
    "A body",
    "the saved body stays on disk",
  );
});
