import { test } from "node:test";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import assert from "node:assert/strict";
import { commitTree, scenario } from "./helpers/reviewScenario.ts";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { cachedScopeDiff, prefetchLineMaps, scopeRevs } from "../src/marks.ts";
import { prefetchWriteDiffs } from "../src/reviewWrites.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { headView, summary, syncViewed } from "../src/review.ts";
import {
  currentWhitespaceMode,
  loadWhitespaceMode,
  setWhitespaceMode,
} from "../src/whitespaceMode.ts";
import { fakeGitHub, githubFor } from "./helpers/fakeGitHub.ts";
import { installGitCallSpy } from "./helpers/gitSpy.ts";
import { tmpDir } from "./helpers/tmp.ts";
import type { RangeViewPayload } from "@purr/api-types";

void test("views and summary in hidden mode count only what the mode asks of the reader", async (t) => {
  const s = await scenario(t, [
    // base
    {
      "w.ts": "line1\n  line2\n",
      "x.ts": "item1\n  item2\n",
    },
    // c1: changes w.ts by indentation only
    {
      "w.ts": "line1\n    line2\n",
    },
    // c2: changes w.ts for real and x.ts by indentation only
    {
      "w.ts": "line1\n    line2-modified\n",
      "x.ts": "item1\n    item2\n",
    },
  ]);

  // Start in hidden mode
  await s.setMode("hidden");

  // 1. GET session in hidden mode
  const hiddenSession = await s.session();
  assert.equal(hiddenSession.mode, "hidden");
  assert.equal(hiddenSession.summary.mode, "hidden");

  const xHead = hiddenSession.headFiles.find((f) => f.path === "x.ts");
  const wHead = hiddenSession.headFiles.find((f) => f.path === "w.ts");
  assert.ok(xHead);
  assert.ok(wHead);
  assert.equal(xHead.nothingToReview, true);
  assert.equal(xHead.coverage?.total, 0);
  assert.equal(wHead.nothingToReview, undefined);
  assert.ok((wHead.coverage?.total ?? 0) > 0);

  // summary.total excludes x.ts
  assert.equal(hiddenSession.summary.total, 1);
  assert.equal(hiddenSession.summary.size.total, wHead.coverage?.total);

  // 2. Commit views in hidden mode
  const [c1, c2] = hiddenSession.commits;
  assert.ok(c1);
  assert.ok(c2);
  assert.equal(c1.mode, "hidden");
  assert.equal(c2.mode, "hidden");

  // c1: w.ts has nothingToReview: true, fileCount 0, reviewedCount 0
  const c1w = c1.files.find((f) => f.path === "w.ts");
  assert.ok(c1w);
  assert.equal(c1w.nothingToReview, true);
  assert.equal(c1.fileCount, 0);
  assert.equal(c1.reviewedCount, 0);

  // c2: w.ts counts, x.ts has nothingToReview: true, fileCount 1, reviewedCount 0
  const c2x = c2.files.find((f) => f.path === "x.ts");
  const c2w = c2.files.find((f) => f.path === "w.ts");
  assert.ok(c2x);
  assert.ok(c2w);
  assert.equal(c2x.nothingToReview, true);
  assert.equal(c2w.nothingToReview, undefined);
  assert.equal(c2.fileCount, 1);
  assert.equal(c2.reviewedCount, 0);

  // 3. GET range in hidden mode carries mode
  const rangeRes = await fetch(`${s.pr}/range?from=${s.oids[1]}&to=${s.oids[2]}`);
  assert.equal(rangeRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test response
  const rangePayload = (await rangeRes.json()) as RangeViewPayload;
  assert.equal(rangePayload.mode, "hidden");

  // 4. With whitespace shown: no file has nothingToReview, counts as today
  await s.setMode("shown");

  const shownSession = await s.session();
  assert.equal(shownSession.mode, "shown");
  assert.equal(shownSession.summary.mode, "shown");

  const xShown = shownSession.headFiles.find((f) => f.path === "x.ts");
  const wShown = shownSession.headFiles.find((f) => f.path === "w.ts");
  assert.ok(xShown);
  assert.ok(wShown);
  assert.equal(xShown.nothingToReview, undefined);
  assert.equal(wShown.nothingToReview, undefined);
  assert.equal(shownSession.summary.total, 2);

  const [c1Shown] = shownSession.commits;
  assert.ok(c1Shown);
  assert.equal(c1Shown.mode, "shown");
  assert.equal(c1Shown.fileCount, 1);
  assert.equal(c1Shown.files[0]?.nothingToReview, undefined);
});

void test("rename with whitespace-only edits is lineless: true and counted in hidden mode", async (t) => {
  const baseLines = Array.from({ length: 8 }, (_, i) => `line${i + 1}\n`).join("");
  const headLines = Array.from({ length: 8 }, (_, i) =>
    i === 1 ? "line2  \n" : `line${i + 1}\n`,
  ).join("");

  const s = await scenario(t, [{ "r.ts": baseLines }, { "r.ts": null, "s.ts": headLines }]);

  await s.setMode("hidden");

  const hiddenSession = await s.session();
  assert.equal(hiddenSession.mode, "hidden");

  const sFile = hiddenSession.headFiles.find((f) => f.path === "s.ts");
  assert.ok(sFile);
  assert.equal(sFile.lineless, true);
  assert.equal(sFile.nothingToReview, undefined);

  // counted in summary and commit
  assert.equal(hiddenSession.summary.total, 1);
  const [c1] = hiddenSession.commits;
  assert.ok(c1);
  assert.equal(c1.fileCount, 1);
  assert.equal(c1.files[0]?.lineless, true);
  assert.equal(c1.files[0]?.nothingToReview, undefined);
});

void test("fresh PR with no records in hidden mode warms hidden diff during prefetchLineMaps", async (t) => {
  const root = initRepo(t, "purr-prefetch-ws-");
  const base = commitTree(root, { "a.ts": "1\n  2\n" }, "base");
  const head = commitTree(root, { "a.ts": "1\n    2\n" }, "c1");
  const session = sessionFor(root, [base, head], { marks: [], acks: [], collapsed: [], notes: [] });

  const revs = { base, head };
  assert.equal(cachedScopeDiff(session, revs, "hidden"), null);

  await prefetchLineMaps(session, [undefined, { kind: "commit", oid: head }], [], "hidden");
  assert.notEqual(cachedScopeDiff(session, revs, "hidden"), null);

  // Any patch run: the hidden overlay derives from the shown load, so a miss
  // would show up as another `git diff`.
  const spy = installGitCallSpy(t, '*" diff "*');
  await scopeCoverage(session, undefined, "hidden");
  await scopeCoverage(session, { kind: "commit", oid: head }, "hidden");
  assert.equal(spy.count(), 0, "no scope diff spawned after prefetch");
});

void test("after a hidden-mode write's prefetch (prefetchWriteDiffs), the hidden scope diffs of the scopes it writes are cached", async (t) => {
  const root = initRepo(t, "purr-prefetch-write-");
  const base = commitTree(root, { "a.ts": "1\n  2\n" }, "base");
  const c1 = commitTree(root, { "a.ts": "1\n    2\n" }, "c1");
  const head = commitTree(root, { "a.ts": "1\n    2-real\n" }, "c2");
  const session = sessionFor(root, [base, c1, head], {
    marks: [],
    acks: [],
    collapsed: [],
    notes: [],
  });

  const revs = { base, head };
  const c1Revs = await scopeRevs(session, { kind: "commit", oid: c1 });
  assert.equal(cachedScopeDiff(session, revs, "hidden"), null);
  assert.equal(cachedScopeDiff(session, c1Revs, "hidden"), null);

  await prefetchWriteDiffs(session, {
    scope: "head",
    expectedBase: base,
    expectedHead: head,
    mode: "hidden",
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });

  assert.notEqual(cachedScopeDiff(session, revs, "hidden"), null);
  assert.notEqual(cachedScopeDiff(session, c1Revs, "hidden"), null);
});

void test("status and sync paths compute in hidden mode when state file is hidden", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [
                { path: "real.txt", viewerViewedState: "UNVIEWED" },
                { path: "ws.txt", viewerViewedState: "UNVIEWED" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );

  const root = initRepo(t, "purr-cli-ws-");
  const base = commitTree(root, { "real.txt": "1\n", "ws.txt": "a\n  b\n" }, "base");
  const head = commitTree(root, { "real.txt": "2\n", "ws.txt": "a\n    b\n" }, "c1");

  const stateDir = tmpDir(t, "purr-cli-state-");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(async () => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
    await setWhitespaceMode("shown", stateDir);
  });

  // Flip persisted state file to hidden
  await setWhitespaceMode("hidden", stateDir);

  const session = sessionFor(root, [base, head], { marks: [], acks: [], collapsed: [], notes: [] });
  // The session's own account's client: a lease is never served through another's.
  const github = githubFor(gh, session.account);
  session.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github,
    connectivity: gh.connectivity,
  };

  // 1. Status path: loadWhitespaceMode loads hidden; summary excludes ws.txt
  loadWhitespaceMode(stateDir);
  const mode = currentWhitespaceMode();
  assert.equal(mode, "hidden");

  const statusSummary = await summary(session, mode);
  assert.equal(statusSummary.mode, "hidden");
  assert.equal(statusSummary.total, 1); // excludes whitespace-only ws.txt

  const files = await headView(session, mode);
  const wsFile = files.find((f) => f.path === "ws.txt");
  assert.equal(wsFile?.nothingToReview, true);

  // 2. Sync path: syncViewed computes in the already-loaded mode
  const syncResult = await syncViewed(session, {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github,
    connectivity: gh.connectivity,
  });
  assert.equal(syncResult.total, 1); // whitespace-only file is excluded as it has nothing to review in hidden mode
  assert.equal(currentWhitespaceMode(), "hidden");
});

void test("summary and commit views in hidden mode count reviewed files and units", async (t) => {
  const s = await scenario(t, [
    {
      "w.ts": "line1\n  line2\n",
      "x.ts": "item1\n  item2\n",
    },
    {
      "w.ts": "line1\n    line2-modified\n",
      "x.ts": "item1\n    item2\n",
    },
  ]);

  await s.setMode("hidden");
  await s.check("w.ts", "head", true, "hidden");

  const hiddenSession = await s.session();
  assert.equal(hiddenSession.summary.total, 1);
  assert.equal(hiddenSession.summary.reviewed, 1);
  assert.equal(hiddenSession.summary.remaining, 0);
  assert.ok((hiddenSession.summary.size.total ?? 0) > 0);
  assert.equal(hiddenSession.summary.size.reviewed, hiddenSession.summary.size.total);

  const [c1] = hiddenSession.commits;
  assert.ok(c1);
  assert.equal(c1.fileCount, 1);
  assert.equal(c1.reviewedCount, 1);
});
