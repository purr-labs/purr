// "Changes since my last review": the viewer's-last-review GraphQL query and
// its mapping, the three awkward resolution cases (no prior review, a
// force-pushed-away review commit, a review at head), and the scope's own
// range assembly — the file list must equal `git diff <reviewedOid>..<head>`,
// with blobs (and so reviewed state) resolved at head.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { installFakeGh } from "./helpers/fakeGh.ts";
import { viewerLastReview } from "../src/github.ts";
import { parseSinceScope, resolveSince, sinceScope } from "../src/range.ts";
import { diffFor, rangeView, resolveLastReview, setFileReviewed } from "../src/review.ts";
import type { Session } from "../src/review.ts";
import { parseCommitParam, requireSince } from "../src/server.ts";

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

/** Isolates every test's `persist()` call from the real state dir. */
const isolateState = (t: TestContext): void => {
  withEnv(t, { PURR_STATE_DIR: mkdtempSync(join(tmpdir(), "purr-since-state-")) });
};

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/**
 * A PR of three commits past base (same shape as the range tests' fixture):
 * c1 touches a.ts, c2 touches b.ts and adds c.ts, c3 rewrites b.ts. Plus
 * `orphan` — a commit built on c1 and then abandoned, standing in for a
 * force-pushed-away review commit whose nearest surviving ancestor is c1.
 */
const buildFixture = () => {
  const root = mkdtempSync(join(tmpdir(), "purr-since-"));
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  const oid = (rev = "HEAD") => shell(root, `git rev-parse ${rev}`).trim();

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
  commit("base");
  const base = oid();

  writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
  commit("c1");
  const c1 = oid();

  // The abandoned line of history: a commit on top of c1 that the "force
  // push" then replaced. Its object survives locally (purr had fetched it),
  // which is exactly when the nearest-ancestor fallback can work.
  writeFileSync(join(root, "a.ts"), "export const a = 99;\n");
  commit("orphan");
  const orphan = oid();
  shell(root, `git reset -q --hard ${c1}`);

  writeFileSync(join(root, "b.ts"), "export const b = 2;\n");
  writeFileSync(join(root, "c.ts"), "export const c = 1;\n");
  commit("c2");
  const c2 = oid();

  writeFileSync(join(root, "b.ts"), "export const b = 3;\n");
  commit("c3");
  const c3 = oid();

  return { root, base, c1, c2, c3, orphan };
};

const fakeSession = (
  root: string,
  base: string,
  head: string,
  commits: { oid: string }[],
): Session => ({
  repo: "o/r",
  // Only `.commits` and `.id` are read off the PR here.
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  pr: { id: "PR_kwDO_fake", number: 1, commits } as Session["pr"],
  head,
  base,
  state: { approved: {}, collapsed: [], labels: [] },
  dir: root,
});

const REVIEW_RESPONSE = (
  oid: string | null,
  state = "COMMENTED",
  submittedAt = "2026-08-31T10:00:00Z",
) =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviews: {
            nodes: oid === null ? [] : [{ state, submittedAt, commit: { oid } }],
          },
        },
      },
    },
  });

const VIEWER_RESPONSE = JSON.stringify({ data: { viewer: { login: "octocat" } } });

/* ------------------------------------------------------ the GraphQL query */

void test("viewerLastReview asks for the viewer's last submitted review and maps it", async (t) => {
  const gh = installFakeGh(t);
  gh.respondWhen("viewer{login}", VIEWER_RESPONSE);
  gh.respondWhen("reviews(last:1", REVIEW_RESPONSE("f".repeat(40), "CHANGES_REQUESTED"));

  const review = await viewerLastReview("octo/purr", 7);
  assert.deepEqual(review, {
    oid: "f".repeat(40),
    submittedAt: "2026-08-31T10:00:00Z",
    state: "CHANGES_REQUESTED",
  });

  const queries = gh
    .calls()
    .map((args) => args.find((arg) => arg.startsWith("query=")) ?? "")
    .filter(Boolean);
  assert.equal(queries.length, 2, "one viewer-login call, one reviews call");
  const reviewsQuery = queries.find((query) => query.includes("reviews(")) ?? "";
  // last:1 + author + exactly the three SUBMITTED states (never PENDING,
  // which is the viewer's own draft, nor DISMISSED, which was retracted).
  assert.match(reviewsQuery, /reviews\(last:1,author:\$author,/);
  assert.match(reviewsQuery, /states:\[APPROVED,CHANGES_REQUESTED,COMMENTED\]/);
  assert.match(reviewsQuery, /commit\{oid\}/);
  assert.doesNotMatch(reviewsQuery, /PENDING|DISMISSED/);
  // The author filter is the authenticated login, passed as a real variable.
  const reviewsCall = gh.calls().find((args) => args.some((arg) => arg.includes("reviews("))) ?? [];
  assert.ok(reviewsCall.includes("author=octocat"), reviewsCall.join(" "));
  assert.ok(reviewsCall.includes("number=7"));
});

void test("viewerLastReview reports no prior review as null, not an error", async (t) => {
  const gh = installFakeGh(t);
  gh.respondWhen("viewer{login}", VIEWER_RESPONSE);
  gh.respondWhen("reviews(last:1", REVIEW_RESPONSE(null));
  assert.equal(await viewerLastReview("octo/purr", 7), null);
});

void test("viewerLastReview ignores a review GitHub reports without a commit", async (t) => {
  const gh = installFakeGh(t);
  gh.respondWhen("viewer{login}", VIEWER_RESPONSE);
  gh.respondWhen(
    "reviews(last:1",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviews: {
              nodes: [{ state: "COMMENTED", submittedAt: "2026-01-01T00:00:00Z", commit: null }],
            },
          },
        },
      },
    }),
  );
  assert.equal(await viewerLastReview("octo/purr", 7), null);
});

/* ----------------------------------------------------- the scope's spelling */

void test("parseSinceScope accepts since:<full oid> and nothing else", () => {
  const oid = "a".repeat(40);
  assert.equal(parseSinceScope(sinceScope(oid)), oid);
  assert.equal(parseSinceScope(oid), null);
  assert.equal(parseSinceScope("head"), null);
  assert.equal(parseSinceScope("since:abc"), null);
  assert.equal(parseSinceScope(`since:${oid}..${oid}`), null);
});

void test("resolveSince diffs the anchor exclusively against head, PR commits only", () => {
  const [a, b, c] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const commits = [{ oid: a }, { oid: b }, { oid: c }];
  assert.deepEqual(resolveSince(commits, c, a), { from: a, to: c, exclusiveFrom: true });
  assert.equal(resolveSince(commits, c, "d".repeat(40)), null);
});

void test("the since scope's params validate like every other scope", () => {
  const [a, b, c] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const commits = [{ oid: a }, { oid: b }, { oid: c }];
  assert.deepEqual(parseCommitParam(commits, c, `since:${a}`), {
    range: { from: a, to: c, exclusiveFrom: true },
  });
  assert.throws(() => parseCommitParam(commits, c, "since:abc"), /since:<full 40-hex oid>/);
  assert.throws(
    () => parseCommitParam(commits, c, `since:${"d".repeat(40)}`),
    /must name a commit of this pull request/,
  );
  assert.throws(() => requireSince(commits, c, null), /since must be a string/);
});

/* ------------------------------------------------------------- resolution */

void test("resolveLastReview anchors on the reviewed commit when it is still a PR commit", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture();
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: c1,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "COMMENTED",
  });
  assert.equal(resolved?.reviewedOid, c1);
  assert.equal(resolved?.sinceOid, c1);
  assert.equal(resolved?.rebased, false);
  assert.equal(resolved?.atHead, false);
  assert.equal(resolved?.sinceShort, c1.slice(0, resolved.sinceShort?.length));
});

void test("resolveLastReview with no prior review is null (feature absent, not an error)", (t) => {
  isolateState(t);
  const { root, base, c1, c3 } = buildFixture();
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c3 }]);
  assert.equal(resolveLastReview(session, null), null);
});

void test("a review submitted at head reports atHead — nothing new since it", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture();
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: c3,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "APPROVED",
  });
  assert.equal(resolved?.sinceOid, c3);
  assert.equal(resolved?.atHead, true);
});

void test("a force-pushed-away review commit falls back to its nearest surviving ancestor", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3, orphan } = buildFixture();
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: orphan,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "COMMENTED",
  });
  // The review's own commit is gone from the PR; c1 (the merge base with the
  // rewritten head) is the closest commit both histories still share.
  assert.equal(resolved?.reviewedOid, orphan);
  assert.equal(resolved?.sinceOid, c1);
  assert.equal(resolved?.rebased, true);
  assert.equal(resolved?.atHead, false);
});

void test("a force-push with no surviving PR-commit ancestor leaves the scope unavailable", (t) => {
  isolateState(t);
  const { root, base, c2, c3, orphan } = buildFixture();
  // c1 is no longer a PR commit either, so the merge base (c1) resolves to
  // nothing the PR names — better unavailable than diffing something arbitrary.
  const session = fakeSession(root, base, c3, [{ oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: orphan,
    submittedAt: "2026-08-31T10:00:00Z",
    state: "COMMENTED",
  });
  assert.equal(resolved?.sinceOid, null);
  assert.equal(resolved?.sinceShort, null);
  assert.equal(resolved?.rebased, false);
});

void test("a review commit whose object is not even fetchable leaves the scope unavailable", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture();
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const resolved = resolveLastReview(session, {
    oid: "d".repeat(40),
    submittedAt: "2026-08-31T10:00:00Z",
    state: "COMMENTED",
  });
  assert.equal(resolved?.sinceOid, null);
});

/* --------------------------------------------------------- range assembly */

void test("the since scope's file list is exactly git diff <reviewedOid>..<head>", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture();
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const range = resolveSince(session.pr.commits, session.head, c1);
  assert.ok(range);
  const view = rangeView(session, range);

  const expected = shell(root, `git diff --name-only ${c1}..${c3}`).trim().split("\n").toSorted();
  assert.deepEqual(view.files.map((file) => file.path).toSorted(), expected);
  // a.ts was c1's own change — it is REVIEWED, so it must not appear; the
  // inclusive range form (`from^..to`) would have wrongly included it.
  assert.deepEqual(
    view.files.map((file) => file.path),
    ["b.ts", "c.ts"],
  );
  assert.deepEqual(
    rangeView(session, { from: c2, to: c3 }).files.map((file) => file.path),
    ["b.ts", "c.ts"],
  );
  // The diff text agrees with the file list.
  const diff = diffFor(session, { range, path: "b.ts" });
  assert.equal(diff.files[0]?.path, "b.ts");
  assert.match(diff.files[0]?.hunks[0]?.lines.map((line) => line.text).join("\n") ?? "", /b = 3/);
});

void test("since-scope blobs resolve at head, so files reviewed there stay reviewed", (t) => {
  isolateState(t);
  const { root, base, c1, c2, c3 } = buildFixture();
  const session = fakeSession(root, base, c3, [{ oid: c1 }, { oid: c2 }, { oid: c3 }]);
  const range = resolveSince(session.pr.commits, session.head, c1);
  assert.ok(range);
  // Marking b.ts reviewed in the HEAD scope (no commit) must show up in the
  // since scope, because both key on the head blob.
  setFileReviewed(session, { path: "b.ts", reviewed: true });
  const view = rangeView(session, range);
  assert.equal(view.files.find((file) => file.path === "b.ts")?.reviewed, true);
  assert.equal(view.files.find((file) => file.path === "c.ts")?.reviewed, false);
  assert.equal(view.to, c3);
  assert.equal(view.from, c1);
});
