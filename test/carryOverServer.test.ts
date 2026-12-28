// The server's side of the rebase carry-over:
// a session built over stranded records schedules a carry-over off the
// request path, writes it, and announces it on the event stream.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { commitTree, scenario } from "./helpers/reviewScenario.ts";
import { initRepo, startPrServer } from "./helpers/prServer.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { advanceHistoryGeneration } from "../src/historyGeneration.ts";
import { createPrOwners } from "../src/prOwners.ts";
import type { SessionPayload } from "@purr/api-types";
import type { CarryOverLogEntry, Mark, SavedReview } from "../src/state.ts";
import { located } from "./helpers/wireKeys.ts";

for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete process.env[k];

const SIX = "1\n2\n3\n4\n5\n6\n";

const readCarryOvers = (): CarryOverLogEntry[] => {
  const dir = process.env.PURR_STATE_DIR;
  if (!dir) return [];
  const stateFile = join(dir, "octo__smoke__1.json");
  const raw: unknown = JSON.parse(readFileSync(stateFile, "utf8"));
  if (
    typeof raw === "object" &&
    raw !== null &&
    "carryOvers" in raw &&
    Array.isArray((raw as { carryOvers?: unknown }).carryOvers)
  ) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return (raw as { carryOvers: CarryOverLogEntry[] }).carryOvers;
  }
  return [];
};

/** An open event stream; `next(name)` resolves with the next event of that name. */
interface Events {
  next: (name: string) => Promise<unknown>;
  close: () => void;
}

const openEvents = (url: string): Promise<Events> =>
  new Promise((resolve, reject) => {
    const queued: { name: string; data: unknown }[] = [];
    const waiting: { name: string; resolve: (data: unknown) => void }[] = [];
    let buffer = "";
    const req = http.get(url, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          let name = "message";
          let data = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) name = line.slice(7).trim();
            else if (line.startsWith("data: ")) data = line.slice(6);
          }
          if (data === "") continue;
          const parsed: unknown = JSON.parse(data);
          const i = waiting.findIndex((w) => w.name === name);
          if (i >= 0) waiting.splice(i, 1)[0]!.resolve(parsed);
          else queued.push({ name, data: parsed });
        }
      });
      resolve({
        next: (name) => {
          const i = queued.findIndex((e) => e.name === name);
          if (i >= 0) return Promise.resolve(queued.splice(i, 1)[0]!.data);
          return new Promise((r) => waiting.push({ name, resolve: r }));
        },
        close: () => req.destroy(),
      });
    });
    req.on("error", reject);
  });

void test(
  "a rebase carries review across it, announces it, and the payload that triggered it does not wait",
  { timeout: 30_000 },
  async (t) => {
    const s = await scenario(t, [{ "a.ts": SIX }, { "a.ts": `${SIX}7\n8\n` }]);
    const res = await s.lines(s.oids[1]!, "a.ts", "RIGHT", 7, 8, true);
    assert.equal(res.status, 200);
    const oldCommit = s.oids[1]!;
    assert.equal(s.records().marks[0]?.markedAt, oldCommit);

    await s.rewrite([{ "z.txt": "z\n" }, { "a.ts": `${SIX}7\n8\n` }]);
    const events = await openEvents(s.events());
    t.after(events.close);

    // Building the session schedules the carry-over. Its patch-id read is held
    // until this payload is in hand, so a payload that waited for the
    // carry-over would never arrive.
    const held = installGitBarrier(t, '*"patch-id --stable"*');
    const first = await s.session();
    assert.equal(first.summary.carryOver, null);
    await held.captured();
    held.release();

    assert.deepEqual(await events.next("review-records-updated"), {
      locator: located({ owner: "octo", repo: "smoke", number: 1 }).locator,
    });
    const after = await s.session();
    const entry = after.summary.carryOver;
    assert.ok(entry, "the summary names the carry-over");
    assert.deepEqual(
      [entry.mode, entry.matched, entry.unmatched, entry.keptLines, entry.lostLines],
      ["commits", 1, 0, 2, 0],
    );
    assert.equal(s.records().marks[0]?.markedAt, s.oids[1]);
    assert.deepEqual((await s.coverage(s.oids[1]!, "a.ts")).newLines, [7, 8]);
    assert.deepEqual((await s.coverage("head", "a.ts")).newLines, [7, 8]);
  },
);

void test("a head that is only looked at is noted once the PR has reviews", async (t) => {
  const s = await scenario(t, [{ "a.ts": SIX }, { "a.ts": `${SIX}7\n` }]);
  await s.lines(s.oids[1]!, "a.ts", "RIGHT", 7, 7, true);
  const reviewed = s.oids[1]!;
  await s.push({ "b.ts": "b\n" });
  await s.session();
  for (let i = 0; i < 100 && s.heads().length !== 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(s.heads(), [reviewed, s.oids.at(-1)]);
});

void test("the name a file is found under is kept with a carry-over too", async (t) => {
  const s = await scenario(t, [{ "a.ts": SIX }, { "a.ts": SIX.slice(2) }]);
  assert.equal((await s.lines(s.oids[1]!, "a.ts", "LEFT", 1, 1, true)).status, 200);
  // Another file at its path, so that git does not say it was renamed.
  await s.rewrite([{ "a.ts": "other\n", "b.ts": SIX }, { "z.txt": "z\n" }]);
  await s.session();
  const names = (): string[] =>
    s.saved().flatMap(({ returned = [] }) => returned.map(({ path }) => path));
  for (let i = 0; i < 100 && names().length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(names(), ["b.ts"]);
});

for (const when of [
  "when the PR is opened",
  "once the reviewed commit is fetched",
  "once git answers again",
] as const) {
  void test(`the name a reviewed file is found under is kept ${when}`, async (t) => {
    const root = initRepo(t, "purr-cosrv-named-");
    const git = (...args: string[]): string =>
      execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    const baseOid = commitTree(root, { "z.txt": "z\n" }, "base");
    const reviewedAt = commitTree(root, { "a.ts": "2\n" }, "reviewed");
    git("reset", "-q", "--hard", baseOid);
    const headOid = commitTree(root, { "b.ts": SIX }, "head");
    const saved: SavedReview = {
      id: "s1",
      reviewedAt,
      reviewedPath: "a.ts",
      path: "a.ts",
      identityAt: `lost:${reviewedAt}:a.ts`,
      markedAt: headOid,
      before: { blob: git("rev-parse", `${headOid}:b.ts`), lines: [[1, 1]] },
      after: { blob: git("rev-parse", `${reviewedAt}:a.ts`), lines: [] },
      base: null,
    };
    const object = join(root, ".git/objects", reviewedAt.slice(0, 2), reviewedAt.slice(2));
    const isLate = when === "once the reviewed commit is fetched";
    if (isLate) renameSync(object, `${object}.away`);
    const owners = createPrOwners();
    const { server, answerOpen, pr } = await startPrServer(t, {
      repoDir: root,
      baseOid,
      headOid,
      commits: [{ oid: headOid, headline: "head" }],
      state: { saved: [saved] },
      owners,
    });
    t.after(() => void server.close());
    const failure = flakyGit(t, "diff-tree", undefined, {
      glob: 'diff-tree*"--diff-filter=AMT"*',
    });
    const isFailing = when === "once git answers again";
    if (isFailing) failure.fail();
    answerOpen();
    await fetch(`${pr}/session`);
    const ledger = owners.forHost("github.com").get("octo/smoke", 1)!;
    const until = async (isDone: () => boolean): Promise<void> => {
      for (let i = 0; i < 100 && !isDone(); i++) await new Promise((r) => setTimeout(r, 20));
    };
    const names = (): string[] =>
      (ledger.state.saved ?? []).flatMap(({ returned = [] }) => returned.map(({ path }) => path));
    if (isLate) {
      await until(() => ledger.state.heads !== undefined);
      assert.deepEqual([ledger.state.heads, names()], [[headOid], []]);
      renameSync(`${object}.away`, object);
      await ledger.read(async (session) => advanceHistoryGeneration(session));
      await fetch(`${pr}/session`);
    }
    if (isFailing) {
      await until(() => failure.failures() > 0 && ledger.state.heads !== undefined);
      assert.deepEqual([ledger.state.heads, names()], [[headOid], []]);
      failure.heal();
    }
    for (let i = 0; i < 100 && names().length === 0; i++) {
      if (isFailing) await fetch(`${pr}/session`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(names(), ["b.ts"]);
  });
}

void test(
  "server carry-over: repeated same-head reads in G1, reset to G2 on the same session, next read re-arms exactly once",
  { timeout: 30_000 },
  async (t) => {
    const root = initRepo(t, "purr-cosrv-rearm-");
    const baseOid = commitTree(root, { "a.ts": SIX }, "base");
    const headOid = commitTree(root, { "a.ts": `${SIX}7\n8\n` }, "head");
    const missingOid = "d".repeat(40);
    const legacyEntry: CarryOverLogEntry = {
      oldTips: [missingOid],
      head: headOid,
      mode: "content",
      reason: "fetch",
      matched: 0,
      unmatched: 1,
      keptLines: 0,
      lostLines: 0,
      at: "2026-09-28T00:00:00.000Z",
      revisions: [missingOid],
    };
    const mark: Mark = {
      id: "m_fetch",
      path: "a.ts",
      oldBlob: "0".repeat(40),
      newBlob: "1".repeat(40),
      oldRange: null,
      newRange: [7, 8],
      markedAt: missingOid,
    };
    const gh = fakeGitHub(t);
    const { server, answerOpen, pr } = await startPrServer(t, {
      repoDir: root,
      baseOid,
      headOid,
      commits: [{ oid: headOid, headline: "head" }],
      gh,
      state: {
        marks: [mark],
        carryOvers: [legacyEntry],
      },
    });
    t.after(() => void server.close());
    answerOpen();

    // 1. Initial read in G1:
    // retryFetch is true (head not yet retried under G1).
    // Carry-over re-arms and runs! It logs a second entry in carryOvers.
    const res1 = await fetch(`${pr}/session`);
    assert.equal(res1.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(readCarryOvers().length, 2, "carry-over ran for G1");

    // 2. Repeated same-head reads in G1:
    // carryOverSeen has session and fetchRetried has G1 -> carry-over does NOT re-run.
    const res2 = await fetch(`${pr}/session`);
    assert.equal(res2.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readCarryOvers().length, 2, "repeated reads in G1 do not run carry-over again");

    // 3. Reset account to G2 on the same session:
    await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
    gh.account.advance(60_000);
    await gh.account.lease();

    // 4. Next read in G2:
    // carryOverSeen was re-armed by account reset, and fetchRetried has 1 !== 2 -> runs for G2!
    const res3 = await fetch(`${pr}/session`);
    assert.equal(res3.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(readCarryOvers().length, 3, "re-arms and runs once for G2");

    // 5. Subsequent reads in G2 do NOT run carry-over again:
    const res4 = await fetch(`${pr}/session`);
    assert.equal(res4.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readCarryOvers().length, 3, "does not duplicate in G2");
  },
);

void test("a review that an undo brings back from before a rewrite is carried over", async (t) => {
  const s = await scenario(t, [{ "a.ts": "guard();\nrun();\n" }, { "a.ts": "run();\n" }]);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.equal((await s.check("a.ts", "head", false)).status, 200);
  assert.equal(s.records().marks.length, 0);
  // Rewrite without restarting the server, so Undo stays available.
  execFileSync("git", ["-C", s.root, "checkout", "-q", "--detach", s.oids[0]!]);
  s.oids.splice(1);
  assert.equal((await s.pushInPlace({ "b.ts": "run();\n" })).status, 200);
  await s.session();
  const head = s.oids[1]!;
  for (let i = 0; i < 100 && !s.heads().includes(head); i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.ok(s.heads().includes(head));
  const undo = await s.write("review/undo", {});
  assert.equal(undo.status, 200);
  assert.match(await undo.text(), /"undone":true/);
  for (let i = 0; i < 100 && !s.records().carryOvers.some((entry) => entry.head === head); i++)
    await new Promise((r) => setTimeout(r, 20));
  const { summary } = await s.session();
  assert.ok(
    summary.changedSinceReview.some(
      (entry) =>
        entry.atHead?.path === "a.ts" &&
        entry.items.some((item) => item.kind === "back" && item.firstLine === "guard();"),
    ),
  );
});

void test("a review git cannot look for is said to be uncompared, and hides no other", async (t) => {
  const root = initRepo(t, "purr-cosrv-two-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const start = commitTree(root, { "x.ts": "x\n" }, "start");
  const old = commitTree(
    root,
    { "a.ts": "guard();\nwork();\n", "g.ts": "check();\njob();\n" },
    "old base",
  );
  const a = commitTree(root, { "a.ts": "work();\n" }, "remove guard");
  const g = commitTree(root, { "g.ts": "job();\n" }, "remove check");
  git("checkout", "-q", "--detach", start);
  const baseOid = commitTree(root, { "renamed.ts": "guard();\nwork();\n" }, "new base");
  const headOid = commitTree(root, { "x.ts": "x2\n" }, "head");
  const saved = (path: string, reviewedAt: string): SavedReview => ({
    id: path,
    reviewedAt,
    reviewedPath: path,
    path,
    identityAt: `lost:${reviewedAt}:${path}`,
    markedAt: headOid,
    before: { blob: git("rev-parse", `${old}:${path}`), lines: [[1, 1]] },
    after: { blob: git("rev-parse", `${reviewedAt}:${path}`), lines: [] },
    base: git("rev-parse", `${old}:${path}`),
  });
  const { server, answerOpen, pr } = await startPrServer(t, {
    repoDir: root,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head" }],
    state: { saved: [saved("a.ts", a), saved("g.ts", g)] },
  });
  t.after(() => void server.close());
  const failure = flakyGit(t, "diff-tree", undefined, {
    glob: 'diff-tree*"--diff-filter=AMT"*' + g + "*",
  });
  failure.fail();
  answerOpen();
  const read = async () => {
    const response = await fetch(`${pr}/session`);
    assert.equal(response.status, 200);
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    return (await response.json()) as SessionPayload;
  };

  await read();
  const check = await fetch(`${pr}/reviewed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "x.ts",
      commit: "head",
      reviewed: true,
      expectedHead: headOid,
      mode: "shown",
    }),
  });
  assert.equal(check.status, 200);
  const during = await read();
  assert.ok(failure.failures() > 0);
  failure.heal();
  const after = await read();
  const warns = (s: typeof during) =>
    s.summary.changedSinceReview.some(
      (entry) =>
        entry.atHead?.path === "renamed.ts" &&
        entry.items.some((item) => item.kind === "back" && item.firstLine === "guard();"),
    );
  assert.ok(warns(after));
  assert.ok(warns(during));
  const unread = (s: typeof during): boolean =>
    s.summary.changedSinceReview.some(({ items }) => items.some(({ kind }) => kind === "unread"));
  assert.deepEqual([unread(during), unread(after)], [true, false]);
});
