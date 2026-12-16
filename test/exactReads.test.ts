// Unit tests for exact, stamped reads (review-revision part 2 task 5):
// GET session, GET range, GET marks, and POST refresh carry stamps, identities,
// complete flags, and undoTop. Revision-keyed caches serve only at matching revisions.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { MarksPayload, RangeViewPayload, SessionPayload } from "@purr/api-types";
import { identityOf, resolutionOf, resolvedHeadScope } from "../src/scopeResolver.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { sessionsOf } from "../src/server.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { scenario } from "./helpers/reviewScenario.ts";
import { commitFile, initRepo, sessionFor, startPrServer } from "./helpers/prServer.ts";
import { emptyReviewState } from "./helpers/ledger.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("GET session answers stamp equal to ledger epoch and revision, head identity, and undoTop", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const sess = await s.session();
  assert.ok(sess.stamp);
  assert.equal(typeof sess.stamp.epoch, "number");
  assert.equal(typeof sess.stamp.revision, "number");
  assert.ok(sess.identities);
  assert.equal(
    sess.identities.head,
    resolutionOf(
      resolvedHeadScope({
        base: sess.base,
        head: sess.head,
        pr: { commits: [] },
        dir: "",
        owner: { scope: createDisposerScope(), account: fakeAccount() },
        account: fakeAccount(),
      }),
    ),
  );
  assert.equal(sess.undoTop, null);

  // After a check, undoTop names the transaction:
  const res = await s.check("a.ts", "head", true);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const json = (await res.json()) as { transactionId: string };
  const after = await s.session();
  assert.equal(after.stamp.revision, sess.stamp.revision + 1);
  assert.ok(after.undoTop);
  assert.equal(after.undoTop.id, json.transactionId);
});

void test("a write raises the revision; the next GET session stamp is one higher", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const before = await s.session();
  const res = await s.check("a.ts", "head", true);
  assert.equal(res.status, 200);
  const after = await s.session();
  assert.equal(after.stamp.revision, before.stamp.revision + 1);
});

void test("a publish that lands while a read computes restarts and answers the later revision", async (t) => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-exact-read-interleave-state-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const state = emptyReviewState();
  const root = initRepo(t, "purr-exact-read-interleave-");
  const oids = [
    commitFile(root, "a.ts", "0\n", "base").oid,
    commitFile(root, "a.ts", "1\n", "c1").oid,
  ];
  const session = sessionFor(root, oids, state);
  const ledger = session.ledger;
  let calls = 0;
  const publishSignal = Promise.withResolvers<void>();
  const publishDone = Promise.withResolvers<void>();
  setImmediate(() => {
    void (async () => {
      await publishSignal.promise;
      await ledger.publish({ install: () => {} });
      publishDone.resolve();
    })();
  });
  const { stamp } = await ledger.read(async () => {
    calls += 1;
    if (calls === 1) {
      publishSignal.resolve();
      await publishDone.promise;
    }
    return true;
  });
  assert.equal(calls, 2);
  assert.equal(stamp.revision, 1);
});

void test("a coverage result cached at revision n is not served at n+1", async (t) => {
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-exact-cov-rev-state-");
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const root = initRepo(t, "purr-exact-cov-rev-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n", "c1");
  const state = emptyReviewState();
  state.marks.push({
    id: "m",
    oldBlob: base.blob,
    newBlob: c1.blob,
    oldRange: null,
    newRange: [1, 1],
    markedAt: c1.oid,
    path: "a.ts",
    context: "all",
    identityAt: c1.oid,
  });
  const session = sessionFor(root, [base.oid, c1.oid], state);
  const first = await scopeCoverage(session, "head", "shown");
  assert.equal(await scopeCoverage(session, "head", "shown"), first);

  // Advance revision through a no-record publish:
  await session.ledger.publish({ install: () => {} });

  // Call at revision n+1 does not serve the cached object:
  const second = await scopeCoverage(session, "head", "shown");
  assert.notEqual(second, first);
});

void test("GET range and GET marks carry stamp, identity and complete: true on a healthy PR", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const rangeRes = await fetch(`${s.pr}/range?from=${s.oids[1]}&to=${s.oids[1]}`);
  assert.equal(rangeRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const rangeJson = (await rangeRes.json()) as RangeViewPayload;
  assert.ok(rangeJson.stamp);
  assert.equal(typeof rangeJson.stamp.epoch, "number");
  assert.equal(typeof rangeJson.stamp.revision, "number");
  assert.equal(typeof rangeJson.identity, "string");
  assert.equal(rangeJson.complete, true);

  const marksRes = await fetch(`${s.pr}/marks?scope=head`);
  assert.equal(marksRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const marksJson = (await marksRes.json()) as MarksPayload;
  assert.ok(marksJson.stamp);
  assert.equal(typeof marksJson.stamp.epoch, "number");
  assert.equal(typeof marksJson.stamp.revision, "number");
  assert.equal(typeof marksJson.identity, "string");
  assert.equal(marksJson.complete, true);
});

void test("POST refresh answer carries a stamp higher than the one before refresh", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  const before = await s.session();
  const refreshRes = await s.pushInPlace({ "a.ts": "1\n2\n3\n" });
  assert.equal(refreshRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const refreshJson = (await refreshRes.json()) as SessionPayload;
  assert.ok(refreshJson.stamp);
  assert.ok(refreshJson.stamp.revision > before.stamp.revision);
  assert.ok(refreshJson.refreshedChecks?.stamp);
  assert.equal(typeof refreshJson.refreshedChecks.stamp.epoch, "number");
  assert.equal(typeof refreshJson.refreshedChecks.stamp.revision, "number");
});

void test("POST refresh's checks carry the state badge's offer, as GET checks does", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n" }]);
  await s.session();
  const refreshRes = await s.pushInPlace({ "a.ts": "1\n2\n3\n" });
  assert.equal(refreshRes.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const refreshJson = (await refreshRes.json()) as SessionPayload;
  assert.ok(refreshJson.refreshedChecks?.stamp);
  // The client adopts these checks whole: an answer without the offer would drop the State
  // menu and Ready for review until the next checks read.
  assert.deepEqual(refreshJson.refreshedChecks.stateActions, ["convert-to-draft", "close"]);
});

void test("marks read must re-resolve head after rebuild", async (t) => {
  const root = initRepo(t, "purr-exact-marks-rebuild-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });
  const beforeRes = await fetch(`${srv.pr}/session`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const before = (await beforeRes.json()) as SessionPayload;
  const session = sessionsOf(srv.server)!.peek(srv.ref)!;
  const c2 = commitFile(root, "a.ts", "1\n2\n3\n", "c2");
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  ledger.read = async (fn) => {
    ledger.read = read;
    await srv.refresh(c2.oid, [
      { oid: before.head, headline: "c1" },
      { oid: c2.oid, headline: "c2" },
    ]);
    return read(fn);
  };
  const response = await fetch(`${srv.pr}/marks?scope=head`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await response.json()) as MarksPayload;
  assert.equal(
    body.head,
    ledger.session.head,
    "head and identity must describe the same projection",
  );
  assert.equal(body.identity, await identityOf(ledger.session, { kind: "head" }));
});

void test("range read must re-resolve head after rebuild", async (t) => {
  const root = initRepo(t, "purr-exact-range-rebuild-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });
  const beforeRes = await fetch(`${srv.pr}/session`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const before = (await beforeRes.json()) as SessionPayload;
  const session = sessionsOf(srv.server)!.peek(srv.ref)!;
  session.lastReview = {
    anchor: "c1",
    reviewedOid: c1.oid,
    reviewedShort: c1.oid.slice(0, 7),
    submittedAt: "2026-09-01T00:00:00Z",
    state: "COMMENTED",
    status: "changes",
    baseline: "exact",
    baseChanged: false,
  };
  const { ensureScope } = await import("../src/scopeResolver.ts");
  await ensureScope(session, { kind: "since", oid: c1.oid });

  const c2 = commitFile(root, "a.ts", "1\n2\n3\n", "c2");
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  ledger.read = async (fn) => {
    ledger.read = read;
    await srv.refresh(c2.oid, [
      { oid: before.head, headline: "c1" },
      { oid: c2.oid, headline: "c2" },
    ]);
    return read(fn);
  };
  const response = await fetch(`${srv.pr}/range?since=${c1.oid}`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await response.json()) as RangeViewPayload;
  assert.equal(response.status, 200);
  assert.equal(body.to, ledger.session.head, "to must match rebuilt head");
  assert.equal(body.identity, await identityOf(ledger.session, { kind: "since", oid: c1.oid }));
});

void test("incomplete commit memo must not be replayed as complete after git heals", async (t) => {
  const root = initRepo(t, "purr-exact-flaky-memo-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });
  await fetch(`${srv.pr}/session`);
  const session = sessionsOf(srv.server)!.peek(srv.ref)!;
  await session.ledger.publish({
    fields: {
      marks: [
        {
          id: "seed",
          path: "a.ts",
          oldBlob: base.blob,
          newBlob: c1.blob,
          oldRange: null,
          newRange: [2, 2],
          markedAt: c1.oid,
          identityAt: c1.oid,
          context: "all",
        },
      ],
    },
  });
  const flaky = flakyGit(t, "diff");
  flaky.fail();
  const firstResponse = await fetch(`${srv.pr}/session`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const first = (await firstResponse.json()) as SessionPayload;
  assert.equal(first.complete, false);
  flaky.heal();
  const secondResponse = await fetch(`${srv.pr}/session`);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const second = (await secondResponse.json()) as SessionPayload;
  const actual = await scopeCoverage(session, { kind: "commit", oid: c1.oid }, "shown");
  assert.equal(second.complete, true);
  assert.equal(
    second.commits[0]!.files[0]!.reviewed,
    actual.get("a.ts")!.reviewed,
    "memoized commit coverage must not keep the failed projection",
  );
});

void test("range must prepare its logical range again after rebuild", async (t) => {
  const root = initRepo(t, "purr-rebuild-range-scope-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });
  await fetch(`${srv.pr}/session`);
  const session = sessionsOf(srv.server)!.peek(srv.ref)!;
  const c2 = commitFile(root, "a.ts", "1\n2\n3\n", "c2");
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  ledger.read = async (fn) => {
    ledger.read = read;
    await srv.refresh(c2.oid, [
      { oid: c1.oid, headline: "c1" },
      { oid: c2.oid, headline: "c2" },
    ]);
    return read(fn);
  };
  const first = await fetch(`${srv.pr}/range?from=${c1.oid}&to=${c1.oid}`);
  assert.equal(first.status, 200);
});

void test("marks must prepare its logical range again after rebuild", async (t) => {
  const root = initRepo(t, "purr-rebuild-marks-scope-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
  });
  await fetch(`${srv.pr}/session`);
  const session = sessionsOf(srv.server)!.peek(srv.ref)!;
  const c2 = commitFile(root, "a.ts", "1\n2\n3\n", "c2");
  const ledger = session.ledger;
  const read = ledger.read.bind(ledger);
  ledger.read = async (fn) => {
    ledger.read = read;
    await srv.refresh(c2.oid, [
      { oid: c1.oid, headline: "c1" },
      { oid: c2.oid, headline: "c2" },
    ]);
    return read(fn);
  };
  const first = await fetch(`${srv.pr}/marks?scope=${c1.oid}..${c1.oid}`);
  assert.equal(first.status, 200);
});
