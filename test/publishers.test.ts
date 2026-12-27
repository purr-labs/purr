// Unit tests for ledger-published state changes (review-revision part 2 task 4):
// attachLastReview, adoptLastReview, older-review paging, scope resolution landings,
// and history generation advances.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Scope } from "@purr/scope";
import { commitTree } from "./helpers/reviewScenario.ts";
import { commitFile, initRepo, sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { emptyReviewState } from "./helpers/ledger.ts";
import { createLedger } from "../src/ledger.ts";
import { createBaseChangeDeps } from "../src/baseChange.ts";
import { attachLastReview, invalidateCommitShapes } from "../src/review.ts";
import { createScopeDeps, ensureScope, entryStateOf } from "../src/scopeResolver.ts";
import type { Session } from "../src/review.ts";
import { save } from "../src/state.ts";
import { githubChangeRef } from "../src/providers/dispatch.ts";

const makeSessionDeps = (gh: ReturnType<typeof fakeGitHub>) => {
  const scopeDeps = createScopeDeps({
    connectivity: gh.connectivity,
    account: gh.account,
    scope: gh.scope,
  });
  return {
    capabilities: PROVIDER_COLUMNS.github,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    scope: gh.scope,
    scopeDeps,
    baseChangeDeps: createBaseChangeDeps({
      github: gh.github,
      connectivity: gh.connectivity,
      account: gh.account,
      scope: gh.scope,
    }),
    youLogins: () => undefined,
  };
};

void test("attachLastReview on current session raises revision by exactly one; second identical call raises nothing", async (t) => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-pub-attach-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-pub-attach-");
  const oids = [
    commitTree(root, { "a.ts": "1\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n" }, "c1"),
  ];
  const state = emptyReviewState();
  const session = sessionFor(root, oids, state);

  const gh = fakeGitHub(t);
  session.account = gh.account;
  session.owner = { scope: gh.scope, account: gh.account };
  session.deps = makeSessionDeps(gh);
  const reviewResponse = JSON.stringify({
    data: {
      viewer: { login: "alice" },
      repository: {
        pullRequest: {
          baseRef: null,
          reviews: {
            pageInfo: { hasPreviousPage: false, startCursor: null },
            nodes: [
              {
                state: "COMMENTED",
                submittedAt: "2026-10-01T12:00:00Z",
                viewerDidAuthor: true,
                commit: { oid: oids[1] },
              },
            ],
          },
          timelineItems: { nodes: [] },
        },
      },
    },
  });
  gh.respondWhen("reviews(last:100", reviewResponse);
  gh.respondWhen("reviews(last:100", reviewResponse);

  // Ensure the since scope first so attachLastReview's own publish is isolated
  await ensureScope(session, { kind: "since", oid: oids[1]! });
  const revBefore = session.ledger.revision;
  await attachLastReview(session);
  assert.equal(session.ledger.revision, revBefore + 1);
  assert.equal(session.viewerLogin, "alice");
  assert.deepEqual(session.reviewCommits, [oids[1]!]);
  assert.equal(session.reviewCommitsBefore, null);
  assert.ok(session.lastReview);
  assert.equal(session.lastReview?.reviewedOid, oids[1]);

  // Calling it again with the same answer raises nothing:
  const revAfter = session.ledger.revision;
  await attachLastReview(session);
  assert.equal(session.ledger.revision, revAfter);
});

void test("attachLastReview on an unattached (building) session assigns fields without advancing revision", async (t) => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-pub-building-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-pub-building-");
  const oids = [
    commitTree(root, { "a.ts": "1\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n" }, "c1"),
  ];
  const state = emptyReviewState();
  const ledger = createLedger({
    change: githubChangeRef("github.com", { owner: "octo", repo: "smoke", number: 1 }),
    repo: "octo/smoke",
    number: 1,
    epoch: 1,
    state,
    save: (repo, pr, saved) => save(repo, pr, saved, "github.com"),
  });
  const gh = fakeGitHub(t);
  const building: Session = {
    snapshotId: "snapshot-test",
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [{ oid: oids[1]!, messageHeadline: "c1" }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: oids[0]!,
    head: oids[1]!,
    state,
    ledger,
    dir: root,
    owner: { scope: gh.scope, account: gh.account },
    account: gh.account,
  };
  assert.equal(ledger.standing(building), "building");

  building.deps = makeSessionDeps(gh);
  gh.respondWhen(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "bob" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  state: "COMMENTED",
                  submittedAt: "2026-10-01T12:00:00Z",
                  viewerDidAuthor: true,
                  commit: { oid: oids[1] },
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );

  await attachLastReview(building);
  assert.equal(ledger.revision, 0);
  assert.equal(building.viewerLogin, "bob");
  assert.ok(building.lastReview);
});

void test("attachLastReview on a retired session assigns nothing and publishes nothing", async (t) => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-pub-retired-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-pub-retired-");
  const oids = [
    commitTree(root, { "a.ts": "1\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n" }, "c1"),
  ];
  const state = emptyReviewState();
  const session = sessionFor(root, oids, state);
  // Creating a new session on the same state retires `session`:
  sessionFor(root, oids, state);
  assert.equal(session.ledger.standing(session), "retired");

  const revBefore = session.ledger.revision;
  const gh = fakeGitHub(t);
  session.deps = makeSessionDeps(gh);
  gh.respondWhen(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "charlie" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  state: "COMMENTED",
                  submittedAt: "2026-10-01T12:00:00Z",
                  viewerDidAuthor: true,
                  commit: { oid: oids[1] },
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );

  await attachLastReview(session);
  assert.equal(session.ledger.revision, revBefore);
  assert.equal(session.viewerLogin, undefined);
  assert.equal(session.lastReview, undefined);
});

void test("a scope landing on current session raises revision by one and entry is not pending afterwards", async (t) => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-pub-scope-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-pub-scope-");
  const oids = [
    commitTree(root, { "a.ts": "1\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n" }, "c1"),
    commitTree(root, { "a.ts": "1\n2\n3\n" }, "c2"),
  ];
  const state = emptyReviewState();
  const session = sessionFor(root, oids, state);
  const revBefore = session.ledger.revision;

  const scope: Scope = { kind: "range", from: oids[1]!, to: oids[2]! };
  const resolved = await ensureScope(session, scope);
  assert.ok(resolved);
  assert.equal(session.ledger.revision, revBefore + 1);
  assert.notEqual(entryStateOf(session, scope), "pending");
});

void test("a history advance through invalidateCommitShapes raises revision by one", async (t) => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-pub-shapes-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-pub-shapes-");
  const oids = [
    commitTree(root, { "a.ts": "1\n" }, "base"),
    commitTree(root, { "a.ts": "1\n2\n" }, "c1"),
  ];
  const state = emptyReviewState();
  const session = sessionFor(root, oids, state);
  const revBefore = session.ledger.revision;

  await invalidateCommitShapes(session);
  assert.equal(session.ledger.revision, revBefore + 1);
});

void test("a newly discovered review outside the current PR commits must resolve on reattach", async (t) => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-pub-last-review-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-adversarial-last-review-");
  const r = commitFile(root, "a.ts", "0\n", "reviewed");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const session = sessionFor(root, [base.oid, c1.oid], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });
  session.reviewCommits = [];
  session.reviewCommitsBefore = null;
  session.viewerLogin = "alice";
  session.lastReview = null;
  const gh = fakeGitHub(t);
  session.deps = makeSessionDeps(gh);
  gh.respondWhen(
    "reviews(last:100",
    JSON.stringify({
      data: {
        viewer: { login: "alice" },
        repository: {
          pullRequest: {
            baseRef: null,
            reviews: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  state: "COMMENTED",
                  submittedAt: "2026-10-01T12:00:00Z",
                  viewerDidAuthor: true,
                  commit: { oid: r.oid },
                },
              ],
            },
            timelineItems: { nodes: [] },
          },
        },
      },
    }),
  );
  await attachLastReview(session);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const lastRev = session.lastReview as { reviewedOid?: string } | null;
  assert.equal(lastRev?.reviewedOid, r.oid);
});
