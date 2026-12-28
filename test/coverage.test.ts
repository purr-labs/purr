import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { writeStateFile } from "./helpers/stateFile.ts";
import { coverageCounts, readCoverage, scopeCoverage, type FileCoverage } from "../src/coverage.ts";
import {
  lineMapReader,
  mapLine,
  mapRange,
  projectMarks,
  scopeDiffFiles,
  scopeKeyOf,
} from "../src/marks.ts";
import { blobAt, commitFile, initRepo, sessionFor } from "./helpers/prServer.ts";
import { flakyCatFile, flakyLineMap } from "./helpers/flakyGit.ts";
import { load, type ReviewState } from "../src/state.ts";
import { tmpDir } from "./helpers/tmp.ts";
import type { DiffFile } from "@purr/api-types";

const empty = (): ReviewState => ({
  collapsed: [],
  notes: [],
  marks: [],
  acks: [],
});

void test("checking in a commit view covers that commit's lines only, not inherited ones", async (t) => {
  const root = initRepo(t, "purr-cov-commit-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  const c1 = commitFile(root, "a.ts", "0\n1\n2\n3\n4\n", "c1");
  const c2 = commitFile(root, "a.ts", "0\n1\n2\n3\n4\n5\n", "c2");
  const state = empty();
  state.marks.push({
    id: "m",
    oldBlob: c1.blob,
    newBlob: c2.blob,
    oldRange: null,
    newRange: [6, 6],
    markedAt: c2.oid,
    path: "a.ts",
    context: `pair:${c1.oid}..${c2.oid}`,
    identityAt: c2.oid,
  });
  const session = sessionFor(root, [base.oid, c1.oid, c2.oid], state);
  assert.deepEqual((await scopeCoverage(session, "head", "shown")).get("a.ts"), {
    path: "a.ts",
    covered: 1,
    total: 5,
    outstanding: 0,
    reviewed: false,
  });
});

void test("coverage read while git could not compare two versions is read again", async (t) => {
  const root = initRepo(t, "purr-cov-unread-map-");
  const base = commitFile(root, "a.ts", "a\nb\n", "base");
  const c1 = commitFile(root, "a.ts", "a\n1\n2\n3\n4\nb\n", "c1");
  const c2 = commitFile(root, "a.ts", "a\n1\n2\n3\n4\nnew\nb\n", "c2");
  const state = empty();
  for (const line of [2, 3, 4, 5]) {
    state.marks.push({
      id: `m${line}`,
      oldBlob: base.blob,
      newBlob: c1.blob,
      oldRange: null,
      newRange: [line, line],
      markedAt: c1.oid,
      path: "a.ts",
      context: "",
      identityAt: c1.oid,
    });
  }
  const session = sessionFor(root, [base.oid, c1.oid, c2.oid], state);
  const covered = async (): Promise<number[]> => [
    ...(await projectMarks(session, "head", "shown")).get("a.ts")!.newLines,
  ];
  const gits = flakyLineMap(t);
  gits.fail();
  assert.deepEqual(await covered(), []);
  assert.equal(gits.failures(), 1, "one try for the pair, whatever the marks on it");
  assert.equal((await scopeCoverage(session, "head", "shown")).get("a.ts")?.covered, 0);
  gits.heal();
  assert.deepEqual(await covered(), [2, 3, 4, 5]);
  assert.equal((await scopeCoverage(session, "head", "shown")).get("a.ts")?.covered, 4);
});

void test("one read answers alike for a pair, though another read has compared it since", async (t) => {
  const root = initRepo(t, "purr-cov-reader-");
  const a = commitFile(root, "a.ts", "a\n", "base");
  const b = commitFile(root, "a.ts", "a\nb\n", "c1");
  const session = sessionFor(root, [a.oid, b.oid], empty());
  const gits = flakyLineMap(t);
  gits.fail();
  const early = lineMapReader(session);
  assert.equal((await early.of(a.blob, b.blob, "a.ts")).unread, true);
  gits.heal();
  assert.equal((await lineMapReader(session).of(a.blob, b.blob, "a.ts")).status, "mapped");
  assert.equal((await early.of(a.blob, b.blob, "a.ts")).unread, true);
  assert.equal(early.isComplete(), false);
});

void test("a reviewed version that is not in the clone any more is not asked for again", async (t) => {
  const root = initRepo(t, "purr-cov-gone-blob-");
  const base = commitFile(root, "a.ts", "a\n", "base");
  const c1 = commitFile(root, "a.ts", "a\nb\n", "c1");
  const state = empty();
  state.marks.push({
    id: "m",
    oldBlob: base.blob,
    newBlob: "1".repeat(40),
    oldRange: null,
    newRange: [2, 2],
    markedAt: c1.oid,
    path: "a.ts",
    context: "",
    identityAt: c1.oid,
  });
  const session = sessionFor(root, [base.oid, c1.oid], state);
  const read = await readCoverage(session, "head", "shown");
  assert.equal(read.coverage.get("a.ts")?.covered, 0);
  assert.equal(read.diffRead, true);
  const gits = flakyLineMap(t, { proveUnused: true });
  gits.fail();
  assert.equal((await readCoverage(session, "head", "shown")).coverage, read.coverage);
});

void test("a line-less change is reviewed only by an ack with an equal ChangeIdentity", async (t) => {
  const root = initRepo(t, "purr-cov-ack-");
  const base = commitFile(root, "run.sh", "echo\n", "base");
  chmodSync(join(root, "run.sh"), 0o755);
  execFileSync("git", ["-C", root, "commit", "-qam", "chmod"]);
  const c1 = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const blob = blobAt(root, c1, "run.sh");
  const change = {
    oldPath: "run.sh",
    newPath: "run.sh",
    oldBlob: blob,
    newBlob: blob,
    oldMode: "100644",
    newMode: "100755",
  };
  const state = empty();
  state.acks.push({
    id: "k",
    change,
    context: `pair:${base.oid}..${c1}`,
    identityAt: c1,
    markedAt: c1,
  });
  const session = sessionFor(root, [base.oid, c1], state);
  assert.equal((await scopeCoverage(session, "head", "shown")).get("run.sh")?.reviewed, true);
  state.acks = [{ ...state.acks[0]!, change: { ...change, oldMode: "100755", newMode: "100644" } }];
  assert.equal(
    (await scopeCoverage(sessionFor(root, [base.oid, c1], state), "head", "shown")).get("run.sh")
      ?.reviewed,
    false,
  );
});

void test("an ack made on another incarnation of the path does not review the file", async (t) => {
  const root = initRepo(t, "purr-cov-ack-inc-");
  const base = commitFile(root, "run.sh", "echo\n", "base");
  execFileSync("git", ["-C", root, "rm", "-q", "run.sh"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "delete"]);
  const c1 = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const c2 = commitFile(root, "run.sh", "echo\n", "recreate");
  chmodSync(join(root, "run.sh"), 0o755);
  execFileSync("git", ["-C", root, "commit", "-qam", "chmod"]);
  const c3 = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const blob = blobAt(root, c3, "run.sh");
  const state = empty();
  state.acks.push({
    id: "k",
    change: {
      oldPath: "run.sh",
      newPath: "run.sh",
      oldBlob: blob,
      newBlob: blob,
      oldMode: "100644",
      newMode: "100755",
    },
    context: "all",
    identityAt: base.oid,
    markedAt: base.oid,
  });
  const session = sessionFor(root, [base.oid, c1, c2.oid, c3], state);
  assert.equal((await scopeCoverage(session, "head", "shown")).get("run.sh")?.reviewed, false);
});

void test("a legacy blob approval covers nothing: approvals are retired", async (t) => {
  const root = initRepo(t, "purr-cov-legacy-approved-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  const c1 = commitFile(root, "a.ts", "0\n1\n2\n", "c1");
  const dir = tmpDir(t, "purr-cov-legacy-state-");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  writeStateFile(dir, "octo/smoke", 1, {
    approved: { "a.ts": [c1.blob] },
    collapsed: [],
    notes: [],
    marks: [],
  });
  const session = sessionFor(root, [base.oid, c1.oid], load("octo/smoke", 1, "github.com"));
  assert.equal(
    (await scopeCoverage(session, "head", "shown")).get("a.ts")?.reviewed ?? false,
    false,
  );
});

void test("projectMarks reports every owner of a covered line", async () => {
  const state = empty();
  const mark = { oldBlob: "o", newBlob: "n", oldRange: null, markedAt: "h", path: "a.ts" };
  state.marks.push(
    { ...mark, id: "1", newRange: [1, 2], context: "all" },
    { ...mark, id: "2", newRange: [2, 2], context: "pair:x..y" },
  );
  const file: DiffFile = {
    path: "a.ts",
    oldPath: "a.ts",
    oldBlob: "o",
    newBlob: "n",
    status: "modified",
    binary: false,
    additions: 2,
    deletions: 0,
    displayPath: "a.ts",
    hunks: [
      {
        header: "@@ -0,0 +1,2 @@",
        oldStart: 0,
        newStart: 1,
        lines: [
          { type: "add", oldNumber: null, newNumber: 1, text: "+1" },
          { type: "add", oldNumber: null, newNumber: 2, text: "+2" },
        ],
      },
    ],
  };
  const session = sessionFor("", ["b", "h"], state);
  const cov = await projectMarks(session, undefined, "shown", {
    diffFiles: [{ ...file, blob: "n", oldBlob: "o" }],
  });
  assert.deepEqual(cov.get("a.ts")?.newOwners.get(2), new Set(["all", "pair:x..y"]));
  assert.deepEqual(cov.get("a.ts")?.newOwners.get(1), new Set(["all"]));
});

void test("mapRange walks hunks once and matches mapLine per line", () => {
  const hunks = [
    { fromStart: 3, fromCount: 1, toStart: 3, toCount: 2 },
    { fromStart: 6, fromCount: 0, toStart: 7, toCount: 1 },
  ];
  const expected = [1, 2, 3, 4, 5, 6, 7, 8]
    .map((l) => mapLine(hunks, l))
    .filter((l): l is number => l !== null);
  assert.deepEqual(mapRange(hunks, [1, 8]), expected);
});

void test("scopeCoverage is cached until a record array is replaced", async (t) => {
  const root = initRepo(t, "purr-cov-cache-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n", "c1");
  const state = empty();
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
  await session.ledger.publish({ fields: { marks: [] } });
  assert.notEqual(await scopeCoverage(session, "head", "shown"), first);
  const again = await scopeCoverage(session, "head", "shown");
  await session.ledger.publish({
    fields: {
      acks: [
        {
          id: "a1",
          change: {
            oldPath: "a.ts",
            newPath: "a.ts",
            oldBlob: "0".repeat(40),
            newBlob: "0".repeat(40),
            oldMode: "100644",
            newMode: "100755",
          },
          context: "all",
          markedAt: c1.oid,
        },
      ],
    },
  });
  assert.notEqual(await scopeCoverage(session, "head", "shown"), again);
});

void test("a commit scope named as a string and as { commit } shares one projection", async (t) => {
  // The re-review list reads a context by its scope string (`<oid>`); the
  // commit rail reads the same commit as `{ commit }`. One projection serves both.
  const root = initRepo(t, "purr-cov-scopekey-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n", "c1");
  const c2 = commitFile(root, "a.ts", "2\n", "c2");
  const state = empty();
  state.marks.push({
    id: "m",
    oldBlob: base.blob,
    newBlob: c1.blob,
    oldRange: null,
    newRange: [1, 1],
    markedAt: c1.oid,
    path: "a.ts",
    context: `pair:${base.oid}..${c1.oid}`,
    identityAt: c1.oid,
  });
  const session = sessionFor(root, [base.oid, c1.oid, c2.oid], state);
  assert.equal(scopeKeyOf(c1.oid), scopeKeyOf({ kind: "commit", oid: c1.oid }));
  assert.equal(scopeKeyOf(undefined), scopeKeyOf("head"));
  const projected = await projectMarks(session, { kind: "commit", oid: c1.oid }, "shown");
  assert.equal(
    await projectMarks(session, c1.oid, "shown"),
    projected,
    "one projection for both names",
  );
  const coverage = await scopeCoverage(session, { kind: "commit", oid: c1.oid }, "shown");
  assert.equal(coverage.get("a.ts")?.covered, 1);
  assert.equal(
    await scopeCoverage(session, c1.oid, "shown"),
    coverage,
    "one coverage read for both names",
  );
});

void test("a scope's diff files are read once per session, whatever the records do", async (t) => {
  const root = initRepo(t, "purr-cov-diffcache-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n", "c1");
  const session = sessionFor(root, [base.oid, c1.oid], empty());
  const revs = { base: base.oid, head: c1.oid };
  const files = await scopeDiffFiles(session, revs, "shown");
  assert.equal(files[0]?.blob, c1.blob);
  assert.equal(files[0]?.oldBlob, base.blob);
  session.state.marks = [];
  assert.equal(await scopeDiffFiles(session, revs, "shown"), files);
});

void test("a replaced marks array shows up in cached coverage", async (t) => {
  const root = initRepo(t, "purr-cov-materialize-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  const c1 = commitFile(root, "a.ts", "0\n1\n2\n", "c1");
  const state = empty();
  state.marks.push({
    id: "m",
    oldBlob: base.blob,
    newBlob: c1.blob,
    oldRange: null,
    newRange: [2, 2],
    markedAt: c1.oid,
    path: "a.ts",
    context: "all",
  });
  const session = sessionFor(root, [base.oid, c1.oid], state);
  assert.equal((await scopeCoverage(session, "head", "shown")).get("a.ts")?.reviewed, false);
  // Every writer publishes through ledger: that is what the cache keys on.
  await session.ledger.publish({
    fields: {
      marks: [...session.state.marks, { ...session.state.marks[0]!, id: "m2", newRange: [3, 3] }],
    },
  });
  assert.equal((await scopeCoverage(session, "head", "shown")).get("a.ts")?.reviewed, true);
});

void test("a failed blob lookup is neither cached nor baked into cached coverage", async (t) => {
  const root = initRepo(t, "purr-cov-blobfail-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  execFileSync("git", ["-C", root, "mv", "a.ts", "b.ts"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "c1"]);
  const c1Oid = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const revs = { base: base.oid, head: c1Oid };
  const session = sessionFor(root, [base.oid, c1Oid], empty());
  const change = {
    oldPath: "a.ts",
    newPath: "b.ts",
    oldBlob: base.blob,
    newBlob: base.blob,
    oldMode: "100644",
    newMode: "100644",
  };
  session.state.acks.push({
    id: "a1",
    change,
    markedAt: c1Oid,
    context: "all",
  });
  const git = flakyCatFile(t);

  git.fail();
  assert.equal((await scopeDiffFiles(session, revs, "shown"))[0]?.blob, "absent");
  assert.equal((await scopeCoverage(session, "head", "shown")).get("b.ts")?.reviewed, false);

  git.heal();
  assert.equal((await scopeDiffFiles(session, revs, "shown"))[0]?.blob, base.blob);
  assert.deepEqual((await scopeCoverage(session, "head", "shown")).get("b.ts"), {
    path: "b.ts",
    covered: 0,
    total: 0,
    outstanding: 0,
    reviewed: true,
    lineless: true,
  });
});

void test("a successful empty scope diff is cached like any other", async (t) => {
  const root = initRepo(t, "purr-cov-empty-scope-");
  const base = commitFile(root, "a.ts", "0\n", "base");
  const c1 = commitFile(root, "a.ts", "0\n1\n", "c1");
  execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "empty"]);
  const c2 = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const state = empty();
  state.marks.push({
    id: "m",
    oldBlob: base.blob,
    newBlob: c1.blob,
    oldRange: null,
    newRange: [2, 2],
    markedAt: c1.oid,
    path: "a.ts",
    context: "all",
  });
  const session = sessionFor(root, [base.oid, c1.oid, c2], state);
  const first = await scopeCoverage(session, { kind: "commit", oid: c2 }, "shown");
  assert.equal(first.size, 0);
  assert.equal(await scopeCoverage(session, { kind: "commit", oid: c2 }, "shown"), first);
});

const cov = (covered: number, total: number, outstanding: number): FileCoverage => ({
  path: "a.ts",
  covered,
  total,
  outstanding,
  reviewed: false,
});

void test("coverageCounts reports what stands out, and no longer claims a check would write nothing", () => {
  const file = { additions: 4, deletions: 0 };
  assert.deepEqual(coverageCounts(cov(4, 4, 2), file), { covered: 4, total: 4, outstanding: 2 });
  assert.deepEqual(coverageCounts(cov(3, 4, 2), file), { covered: 3, total: 4, outstanding: 2 });
  assert.deepEqual(coverageCounts(cov(4, 4, 0), file), { covered: 4, total: 4 });
});
