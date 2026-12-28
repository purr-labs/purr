// File incarnations: a rename continues a file under a new path, while a
// later add at a renamed-away or deleted path starts a different file.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildIncarnations,
  recordIdentity,
  lostIdentity,
  recordRelates,
  sessionIncarnations,
  type RelationTarget,
} from "../src/incarnations.ts";
import type { Session } from "../src/review.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { withLedger } from "./helpers/ledger.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

const C1 = "1".repeat(40),
  C2 = "2".repeat(40),
  C3 = "3".repeat(40),
  BASE = "0".repeat(40);

void test("rename continues an incarnation; recreating the old path starts a new one", () => {
  const inc = buildIncarnations(BASE, [
    { oid: C1, files: [{ path: "b.ts", oldPath: "a.ts", status: "renamed" }] },
    { oid: C2, files: [{ path: "a.ts", status: "added" }] },
  ]);
  assert.equal(inc.at(BASE, "a.ts"), "base:a.ts");
  assert.equal(inc.at(C1, "b.ts"), "base:a.ts");
  assert.equal(inc.at(C1, "a.ts"), null);
  assert.equal(inc.at(C2, "a.ts"), `${C2}:a.ts`);
  assert.equal(inc.at(C2, "b.ts"), "base:a.ts");
});

void test("delete then re-add at the same path is a new incarnation", () => {
  const inc = buildIncarnations(BASE, [
    { oid: C1, files: [{ path: "a.ts", status: "removed" }] },
    { oid: C2, files: [{ path: "a.ts", status: "added" }] },
  ]);
  assert.notEqual(inc.at(C2, "a.ts"), inc.at(BASE, "a.ts"));
});

void test("a record from a dropped commit relates only by its own blobs", () => {
  const inc = buildIncarnations(BASE, [{ oid: C1, files: [{ path: "a.ts", status: "added" }] }]);
  const dropped = { markedAt: C3, oldBlob: "absent", newBlob: "x" };
  assert.equal(inc.hasRev(dropped.markedAt), false);
  const target: RelationTarget = {
    incarnation: `${C1}:a.ts`,
    path: "a.ts",
    oldPath: null,
    claimed: new Set(["a.ts"]),
  };
  // Rejected blob fallback (spec §3: path-less records never relate).
  assert.equal(recordRelates(inc, dropped, target), false);
});

void test("a record of a file no commit has relates by no name, even to a file of unknown identity", () => {
  const inc = buildIncarnations(BASE, [{ oid: C1, files: [{ path: "a.ts", status: "added" }] }]);
  const blobs = { path: "a.ts", markedAt: C1, oldBlob: "v1", newBlob: "absent" };
  const unknown = { incarnation: null, path: "a.ts", oldPath: null, claimed: new Set(["a.ts"]) };
  assert.equal(recordRelates(inc, { ...blobs, identityAt: C3 }, unknown), true);
  const lost = { ...blobs, identityAt: lostIdentity(`${C3}:a.ts`) };
  assert.equal(recordRelates(inc, lost, unknown), false);
  assert.equal(recordIdentity(inc, lost), `lost:${C3}:a.ts`);
});

void test("a record made in a dropped commit on a surviving file does not relate by incarnation", () => {
  // C1 adds a.ts and survives; the record was made in C2, which a force-push
  // replaced with C3. Its identity revision (C1) survives, but because markedAt (C2)
  // was dropped, recordIdentity returns null and the record is in path mode.
  const inc = buildIncarnations(BASE, [
    { oid: C1, files: [{ path: "a.ts", status: "added" }] },
    { oid: C3, files: [{ path: "a.ts", status: "modified" }] },
  ]);
  const record = { path: "a.ts", identityAt: C1, markedAt: C2, oldBlob: "v1", newBlob: "v2" };
  const target: RelationTarget = {
    incarnation: inc.at(C3, "a.ts"),
    path: "b.ts",
    oldPath: null,
    claimed: new Set(["a.ts", "b.ts"]),
  };
  assert.equal(target.incarnation, `${C1}:a.ts`);
  assert.equal(recordIdentity(inc, record), null);
  assert.equal(recordIdentity(inc, { ...record, markedAt: C1 }), `${C1}:a.ts`);
  // In path mode (markedAt: C2), it does not relate across different paths by incarnation.
  assert.equal(recordRelates(inc, record, target), false);
  // When markedAt survives (markedAt: C1), it is identified and relates to target's matching incarnation.
  assert.equal(recordRelates(inc, { ...record, markedAt: C1 }, target), true);
});

void test("an incarnation-less record resolves its incarnation from where it was made", () => {
  const inc = buildIncarnations(BASE, [
    {
      oid: C1,
      files: [
        { path: "a.ts", status: "added" },
        { path: "b.ts", status: "added" },
      ],
    },
    { oid: C2, files: [{ path: "gone.ts", status: "removed" }] },
  ]);
  const record = { path: "a.ts", identityAt: C1, markedAt: C1, oldBlob: "absent", newBlob: "same" };
  const targetB: RelationTarget = {
    incarnation: inc.at(C1, "b.ts"),
    path: "b.ts",
    oldPath: null,
    claimed: new Set(["a.ts", "b.ts"]),
  };
  assert.equal(recordRelates(inc, record, targetB), false);
  assert.equal(recordRelates(inc, record, { ...targetB, incarnation: `${C1}:a.ts` }), true);
  // A record on the file its revision removed resolves at the view's left (BASE).
  const removal = {
    path: "gone.ts",
    identityAt: BASE,
    markedAt: C2,
    oldBlob: "g",
    newBlob: "absent",
  };
  assert.equal(
    recordRelates(inc, removal, {
      incarnation: "base:gone.ts",
      path: "gone.ts",
      oldPath: null,
      claimed: new Set(["gone.ts"]),
    }),
    true,
  );
});

void test("snapshots build from the first parent; a merge's add keeps the side branch's file", () => {
  // Chain order c1 (main line), S (side branch off base, adds a.ts), M
  // (merge of S into c1). M's diff against its first parent c1 reports a.ts
  // as added, but it is S's file.
  const inc = buildIncarnations(BASE, [
    { oid: C1, parents: [BASE], files: [{ path: "x.ts", status: "modified" }] },
    { oid: C2, parents: [BASE], files: [{ path: "a.ts", status: "added" }] },
    { oid: C3, parents: [C1, C2], files: [{ path: "a.ts", status: "added" }] },
  ]);
  assert.equal(inc.at(C2, "a.ts"), `${C2}:a.ts`);
  assert.equal(inc.at(C1, "a.ts"), "base:a.ts");
  assert.equal(inc.at(C3, "a.ts"), `${C2}:a.ts`);
});

void test("a merge importing a side branch's recreated file keeps that file, whatever git calls it", () => {
  // S deletes a.ts, T recreates it; the merge M's first-parent diff calls
  // a.ts modified, but its blob is T's.
  const S = "4".repeat(40);
  const T = "5".repeat(40);
  const inc = buildIncarnations(BASE, [
    { oid: C1, parents: [BASE], files: [{ path: "x.ts", status: "modified", blob: "x2" }] },
    { oid: S, parents: [BASE], files: [{ path: "a.ts", status: "removed" }] },
    { oid: T, parents: [S], files: [{ path: "a.ts", status: "added", blob: "t" }] },
    {
      oid: C3,
      parents: [C1, T],
      files: [{ path: "a.ts", status: "modified", blob: "t" }],
      parentBlobs: [{ "a.ts": "a0" }, { "a.ts": "t" }],
    },
  ]);
  assert.equal(inc.at(C3, "a.ts"), `${T}:a.ts`);
  // A genuine merge edit (no parent holds the merge's blob) keeps the first parent's file.
  const edited = buildIncarnations(BASE, [
    { oid: S, parents: [BASE], files: [{ path: "a.ts", status: "removed" }] },
    { oid: T, parents: [S], files: [{ path: "a.ts", status: "added", blob: "t" }] },
    {
      oid: C3,
      parents: [BASE, T],
      files: [{ path: "a.ts", status: "modified", blob: "resolved" }],
      parentBlobs: [{ "a.ts": "a0" }, { "a.ts": "t" }],
    },
  ]);
  assert.equal(edited.at(C3, "a.ts"), "base:a.ts");
});

void test("a chain commit's parent outside the chain resolves as base", () => {
  const PARENT = "9".repeat(40);
  const inc = buildIncarnations(BASE, [
    { oid: C1, parents: [PARENT], files: [{ path: "a.ts", status: "removed" }] },
  ]);
  assert.equal(inc.hasRev(PARENT), true);
  assert.equal(inc.at(PARENT, "a.ts"), "base:a.ts");
  assert.equal(inc.at(C1, "a.ts"), null);
  assert.equal(inc.hasRev(C2), false);
});

void test("a session whose history build fails is not cached as an empty chain", async (t) => {
  const root = tmpDir(t, "purr-incarnations-retry-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "tester");
  git("config", "user.email", "tester@example.com");
  writeFileSync(join(root, "base.txt"), "base\n");
  git("add", "base.txt");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(root, "a.ts"), "a\n");
  git("add", "a.ts");
  git("commit", "-qm", "c1");
  const c1 = git("rev-parse", "HEAD");

  const scope = createDisposerScope();
  const account = fakeAccount();
  const session: Session = {
    repo: "octo/repo",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ id: "pr_1", number: 1, commits: [{ oid: c1 }] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    base,
    head: c1,
    ...withLedger(
      { collapsed: [], notes: [], marks: [], acks: [] },
      { repo: "octo/repo", number: 1 },
    ),
    dir: join(root, "missing"),
    owner: { scope, account },
    account,
  };
  await assert.rejects(() => sessionIncarnations(session));
  session.dir = root;
  assert.equal((await sessionIncarnations(session)).at(c1, "a.ts"), `${c1}:a.ts`);
});

void test("pathAt names the path an incarnation has at a revision", () => {
  const inc = buildIncarnations(BASE, [
    {
      oid: C1,
      files: [
        { path: "b.ts", oldPath: "a.ts", status: "renamed" },
        { path: "x.ts", status: "removed" },
      ],
    },
    { oid: C2, files: [{ path: "a.ts", status: "added" }] },
  ]);
  assert.equal(inc.pathAt(BASE, "base:a.ts"), "a.ts");
  assert.equal(inc.pathAt(C1, "base:a.ts"), "b.ts");
  assert.equal(inc.pathAt(C2, "base:a.ts"), "b.ts");
  assert.equal(inc.pathAt(C2, `${C2}:a.ts`), "a.ts");
  assert.equal(inc.pathAt(C1, `${C2}:a.ts`), null);
  assert.equal(inc.pathAt(BASE, "base:x.ts"), "x.ts");
  assert.equal(inc.pathAt(C1, "base:x.ts"), null);
  assert.equal(inc.pathAt(C3, "base:a.ts"), null);
});
