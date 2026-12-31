import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { commitTree } from "./helpers/reviewScenario.ts";
import {
  ancestorsAmong,
  firstParentDeltas,
  GitError,
  RepoMissingError,
  setGitLauncherForTests,
} from "../src/git.ts";
import { buildIncarnations, sessionIncarnations } from "../src/incarnations.ts";
import type { ReviewState } from "../src/state.ts";
import { tmpDir } from "./helpers/tmp.ts";

delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

const emptyState = (): ReviewState => ({ collapsed: [], notes: [], marks: [], acks: [] });

void test("1. reader — firstParentDeltas on a repo", async (t) => {
  const root = initRepo(t, "purr-ic-1-");
  const base = commitTree(root, { a: "hello\n", keep: "stay\n" }, "base");
  const R = commitTree(root, { a: null, b: "hello\n" }, "R renames a->b");

  git(root, "checkout", "-q", "--detach", base);
  const side = commitTree(root, { h: "new file\n" }, "side adds h");

  git(root, "checkout", "-q", "--detach", R);
  git(root, "merge", "-q", "--no-edit", side);
  const M = git(root, "rev-parse", "HEAD");

  const pairs = [
    { oid: R, parent: base },
    { oid: M, parent: R },
    { oid: base, parent: null },
    { oid: M, parent: M },
  ];
  const deltas = await firstParentDeltas(pairs, root);

  assert.deepEqual(deltas.get(R), [{ status: "renamed", oldPath: "a", path: "b" }]);
  assert.deepEqual(deltas.get(M), [{ status: "added", oldPath: "h", path: "h" }]);
  assert.deepEqual(deltas.get(base), [
    { status: "added", oldPath: "a", path: "a" },
    { status: "added", oldPath: "keep", path: "keep" },
  ]);
  assert.equal(deltas.has(pairs[3]!.oid + "empty"), false);
  assert.equal(deltas.size, 3);
});

void test("2. main's rename carries into the PR", async (t) => {
  const root = initRepo(t, "purr-ic-2-");
  const O = commitTree(root, { a: "1\n2\n3\n" }, "O");
  const P = commitTree(root, { a: "1\n2\n3\n4\n" }, "P");

  git(root, "checkout", "-q", "--detach", O);
  const N = commitTree(root, { a: null, b: "1\n2\n3\n" }, "N");

  git(root, "checkout", "-q", "--detach", P);
  git(root, "merge", "-q", "--no-edit", N);
  const M = git(root, "rev-parse", "HEAD");

  const session = sessionFor(root, [N, P, M], emptyState());
  const inc = await sessionIncarnations(session);

  assert.equal(inc.at(P, "a"), "base:b");
  assert.equal(inc.at(M, "b"), "base:b");
  assert.equal(inc.at(N, "b"), "base:b");
  assert.equal(inc.at(O, "a"), "base:b");
});

void test("3. main's added file", async (t) => {
  const root = initRepo(t, "purr-ic-3-");
  const B = commitTree(root, { f: "orig\n" }, "B");
  const N = commitTree(root, { h: "hello\n" }, "N adds h");

  git(root, "checkout", "-q", "--detach", B);
  const P = commitTree(root, { f: "changed\n" }, "P edits f");

  git(root, "merge", "-q", "--no-edit", N);
  const M = git(root, "rev-parse", "HEAD");

  const s1 = sessionFor(root, [N, P, M], emptyState());
  const inc1 = await sessionIncarnations(s1);
  assert.equal(inc1.at(M, "h"), "base:h");
  assert.equal(inc1.at(N, "h"), "base:h");

  // Second history: the same, but the merge edits h
  git(root, "checkout", "-q", "--detach", P);
  git(root, "merge", "-q", "--no-commit", N);
  commitTree(root, { h: "hello edited\n" }, "M2 edits h");
  const M2 = git(root, "rev-parse", "HEAD");

  const s2 = sessionFor(root, [N, P, M2], emptyState());
  const inc2 = await sessionIncarnations(s2);
  assert.equal(inc2.at(M2, "h"), "base:h");
  assert.equal(inc2.at(N, "h"), "base:h");
});

void test("4. shallow boundary (pure)", () => {
  const inc = buildIncarnations(
    "B",
    [
      { oid: "c1", parents: ["B"], files: [{ path: "a", status: "modified" }] },
      { oid: "c2", parents: ["c1"], files: [] },
    ],
    undefined,
    new Set(["c1"]),
  );
  assert.equal(inc.at("c1", "a"), null);
  assert.equal(inc.at("c2", "a"), null);
  assert.equal(inc.hasRev("c2"), false);
  assert.equal(inc.hasRev("B"), true);
});

void test("5. ext: recreation (R2)", async (t) => {
  const root = initRepo(t, "purr-ic-5-");
  const O = commitTree(root, { a: "1\n2\n3\n" }, "O");
  const P = commitTree(root, { a: "1\n2\n3\n4\n" }, "P");
  const D = commitTree(root, { a: null }, "D");
  const A = commitTree(root, { a: "1\n2\n3\n4\n" }, "A");

  git(root, "checkout", "-q", "--detach", O);
  const N = commitTree(root, { a: null }, "N");

  git(root, "checkout", "-q", "--detach", A);
  try {
    git(root, "merge", "-q", "--no-edit", N);
  } catch {
    git(root, "add", "a");
    git(root, "commit", "-qm", "M");
  }
  const M = git(root, "rev-parse", "HEAD");

  const session = sessionFor(root, [N, P, D, A, M], emptyState());
  const inc = await sessionIncarnations(session);

  const atP = inc.at(P, "a");
  const atA = inc.at(A, "a");
  const atM = inc.at(M, "a");

  assert.ok(
    atP !== null && atP.startsWith("ext:"),
    `expected ext: prefix for at(P, a), got ${atP}`,
  );
  assert.notEqual(atA, atP);
  assert.equal(atM, atA);
});

void test("6. ext: rename (R1)", async (t) => {
  const root = initRepo(t, "purr-ic-6-");
  const O = commitTree(root, { a: "1\n2\n3\n" }, "O");
  const P = commitTree(root, { a: "1\n2\n3\n4\n" }, "P");
  const R = commitTree(root, { a: null, b: "1\n2\n3\n4\n" }, "R");

  git(root, "checkout", "-q", "--detach", O);
  const N = commitTree(root, { a: null }, "N");

  git(root, "checkout", "-q", "--detach", R);
  try {
    git(root, "merge", "-q", "--no-edit", N);
  } catch {
    git(root, "add", "b");
    git(root, "commit", "-qm", "M");
  }
  const M = git(root, "rev-parse", "HEAD");

  const session = sessionFor(root, [N, P, R, M], emptyState());
  const inc = await sessionIncarnations(session);

  const atR = inc.at(R, "b");
  const atP = inc.at(P, "a");

  assert.equal(atR, atP);
  assert.ok(atR !== null && atR.startsWith("ext:"), `expected ext: prefix, got ${atR}`);
});

void test("7. ext: across main's rename", async (t) => {
  const root = initRepo(t, "purr-ic-7-");
  const O = commitTree(root, { a: "1\n2\n3\n" }, "O");
  const P = commitTree(root, { a: "1\n2\n3\n4\n" }, "P");

  git(root, "checkout", "-q", "--detach", O);
  const N1 = commitTree(root, { a: null, b: "1\n2\n3\n" }, "N1");

  git(root, "checkout", "-q", "--detach", P);
  git(root, "merge", "-q", "--no-edit", N1);
  const M1 = git(root, "rev-parse", "HEAD");

  const D = commitTree(root, { b: null }, "D");

  git(root, "checkout", "-q", "--detach", N1);
  const N2 = commitTree(root, { b: null }, "N2");

  git(root, "checkout", "-q", "--detach", D);
  git(root, "merge", "-q", "--no-edit", N2);
  const M2 = git(root, "rev-parse", "HEAD");

  const session = sessionFor(root, [N2, P, M1, D, M2], emptyState());
  const inc = await sessionIncarnations(session);

  const atN1 = inc.at(N1, "b");
  const atM1 = inc.at(M1, "b");

  assert.equal(atN1, atM1);
  assert.ok(atN1 !== null && atN1.startsWith("ext:"), `expected ext: prefix for N1, got ${atN1}`);
  assert.ok(atM1 !== null && atM1.startsWith("ext:"), `expected ext: prefix for M1, got ${atM1}`);
});

void test("8. rename then re-add in main", async (t) => {
  const root = initRepo(t, "purr-ic-8-");
  commitTree(root, { a: "1\n2\n3\n", c: "c\n" }, "O");
  commitTree(root, { a: null, b: "1\n2\n3\n" }, "A");
  const B = commitTree(root, { a: "x\ny\n" }, "B");
  const C = commitTree(root, { a: null, b: null }, "C");

  git(root, "checkout", "-q", "--detach", B);
  const P = commitTree(root, { c: "c edited\n" }, "P");

  git(root, "merge", "-q", "--no-edit", C);
  const M = git(root, "rev-parse", "HEAD");

  const session = sessionFor(root, [C, P, M], emptyState());
  const inc = await sessionIncarnations(session);

  const atA = inc.at(P, "a");
  const atB = inc.at(P, "b");

  assert.notEqual(atA, null);
  assert.notEqual(atB, null);
  assert.notEqual(atA, atB);
});

void test("9. a rename seen by both comparisons", async (t) => {
  const root = initRepo(t, "purr-ic-9-");
  const O = commitTree(root, { a: "1\n2\n3\n", f: "f\n" }, "O");
  const N = commitTree(root, { a: null, b: "1\n2\n3\n" }, "N");

  git(root, "checkout", "-q", "--detach", O);
  const P = commitTree(root, { f: "f edited\n" }, "P");

  git(root, "merge", "-q", "--no-edit", N);
  const M = git(root, "rev-parse", "HEAD");

  const session = sessionFor(root, [N, P, M], emptyState());
  const inc = await sessionIncarnations(session);

  assert.equal(inc.at(O, "a"), "base:b");
});

/** The git launches that ask how commits descend from each other, while `run` runs. */
const ancestryLaunches = async (run: () => Promise<unknown>): Promise<string[]> => {
  const launches: string[] = [];
  const note = (args: readonly string[]): void => {
    const line = args.join(" ");
    if (/ merge-base /.test(line)) launches.push(line);
  };
  const restore = setGitLauncherForTests((base) => ({
    spawn: (args, options) => {
      note(args);
      return base.spawn(args, options);
    },
    execFile: (args, options) => {
      note(args);
      return base.execFile(args, options);
    },
  }));
  try {
    await run();
  } finally {
    restore();
  }
  return launches;
};

void test("10. a PR that merged its base many times asks about ancestry once a merge", async (t) => {
  const root = initRepo(t, "purr-ic-10-");
  // The base branch adds a file and it is merged in, over and over; then the base moves on
  // without the files, so each is known only through the merged-in parents.
  let main = commitTree(root, { keep: "stay\n" }, "O");
  let pr = commitTree(root, { mine: "mine\n" }, "P");
  const commits = [pr];
  const merged: string[] = [];
  const merges = 8;
  for (let i = 0; i < merges; i += 1) {
    git(root, "checkout", "-q", "--detach", main);
    main = commitTree(root, { [`f${i}`]: `file ${i}\n` }, `N${i}`);
    merged.push(main);
    git(root, "checkout", "-q", "--detach", pr);
    git(root, "merge", "-q", "--no-edit", main);
    pr = git(root, "rev-parse", "HEAD");
    commits.push(pr);
  }
  git(root, "checkout", "-q", "--detach", main);
  const gone = Object.fromEntries(merged.map((_, i) => [`f${i}`, null]));
  const base = commitTree(root, gone, "the base removes them");

  const session = sessionFor(root, [base, ...commits], emptyState());
  let inc: Awaited<ReturnType<typeof sessionIncarnations>> | undefined;
  const launches = await ancestryLaunches(async () => {
    inc = await sessionIncarnations(session);
  });

  // Every file is the one its own base commit added, carried through each later merged parent.
  for (let i = 0; i < merges; i += 1) {
    for (const rev of [...merged.slice(i), pr]) {
      assert.equal(inc!.at(rev, `f${i}`), `ext:${merged[i]}:f${i}`, `f${i} at ${rev}`);
    }
  }
  // The merged-in parents, the fork point and the base: one line, a launch for each but one.
  assert.ok(
    launches.length <= merges + 1,
    `${launches.length} ancestry launches for ${merges} merges`,
  );
});

void test("11. ancestorsAmong answers as git merge-base --is-ancestor does", async (t) => {
  const root = initRepo(t, "purr-ic-11-");
  const at = (from: string, name: string): string => {
    git(root, "checkout", "-q", "--detach", from);
    return commitTree(root, { [name]: `${name}\n` }, name);
  };
  const merge = (into: string, other: string): string => {
    git(root, "checkout", "-q", "--detach", into);
    git(root, "merge", "-q", "--no-edit", "--allow-unrelated-histories", other);
    return git(root, "rev-parse", "HEAD");
  };
  const O = commitTree(root, { o: "o\n" }, "O");
  const F = at(O, "f");
  const A = at(F, "a");
  const B = at(F, "b");
  // A criss-cross: neither merge descends from the other, and both hold A and B.
  const X = merge(A, B);
  const Y = merge(B, A);
  const top = at(merge(X, Y), "top");
  git(root, "checkout", "-q", "--orphan", "other");
  const U = commitTree(root, { u: "u\n" }, "a history of its own");
  const both = merge(top, U);

  const expected = (dir: string, oids: readonly string[]): Record<string, string[]> =>
    Object.fromEntries(
      oids.map((rev) => [
        rev,
        oids
          .filter((oid) => {
            if (oid === rev) return false;
            try {
              execFileSync("git", ["-C", dir, "merge-base", "--is-ancestor", oid, rev], {
                stdio: "ignore",
              });
              return true;
            } catch {
              return false;
            }
          })
          .toSorted(),
      ]),
    );
  const answered = async (
    dir: string,
    oids: readonly string[],
  ): Promise<Record<string, string[]>> => {
    const among = await ancestorsAmong(oids, dir);
    return Object.fromEntries(oids.map((oid) => [oid, [...among.get(oid)!].toSorted()]));
  };

  for (const oids of [
    // F is the common ancestor of the rest, and one of those asked about.
    [F, A, B, X, Y, top],
    // X and Y share two best common ancestors, neither of them asked about.
    [X, Y, top],
    // Layers of two, where only some of the pairs are related.
    [A, B, X, U, both],
    // No common ancestor at all.
    [O, B, U, top, both],
    [top],
  ]) {
    assert.deepEqual(await answered(root, oids), expected(root, oids));
  }

  // A depth-limited clone holding both, each fetched alone: the cut hides that one descends
  // from the other, as it does from `--is-ancestor`.
  const cut = tmpDir(t, "purr-ic-11-cut-");
  git(root, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(cut, "init", "-q", "--bare");
  for (const oid of [top, A]) git(cut, "fetch", "-q", "--depth=1", `file://${root}`, oid);
  assert.deepEqual(await answered(cut, [A, top]), { [A]: [], [top]: [] });
  assert.deepEqual(await answered(cut, [A, top]), expected(cut, [A, top]));
  assert.deepEqual(expected(root, [A, top])[top], [A]);

  assert.deepEqual(await ancestorsAmong([], root), new Map());

  // What git traces is no failure, whatever the answer.
  const traced = process.env.GIT_TRACE;
  process.env.GIT_TRACE = "1";
  try {
    assert.deepEqual(await answered(root, [A, B, X, U, both]), expected(root, [A, B, X, U, both]));
  } finally {
    if (traced === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = traced;
  }
});

void test("12. ancestorsAmong throws when git cannot tell, and the history is built again", async (t) => {
  const root = initRepo(t, "purr-ic-12-");
  const O = commitTree(root, { o: "o\n" }, "O");
  const A = commitTree(root, { x: "x\n" }, "A adds x");
  const between = commitTree(root, { y: "y\n" }, "between");
  const B = commitTree(root, { z: "z\n" }, "B");
  git(root, "checkout", "-q", "--detach", O);
  const base = commitTree(root, { base: "base\n" }, "the base went another way");
  git(root, "checkout", "-q", "--detach", O);
  const P = commitTree(root, { mine: "mine\n" }, "P");
  git(root, "merge", "-q", "--no-edit", A);
  const M1 = git(root, "rev-parse", "HEAD");
  git(root, "merge", "-q", "--no-edit", B);
  const M2 = git(root, "rev-parse", "HEAD");

  await assert.rejects(ancestorsAmong([A, "f".repeat(40)], root), GitError);
  await assert.rejects(ancestorsAmong([A, B], join(root, "gone")), RepoMissingError);

  // Both ends are there and a commit between them is not: git says so, names both as tips, and
  // still exits 0.
  const object = join(root, ".git", "objects", between.slice(0, 2), between.slice(2));
  const session = sessionFor(root, [base, P, M1, M2], emptyState());
  renameSync(object, `${object}.away`);
  await assert.rejects(ancestorsAmong([A, B], root), GitError);
  await assert.rejects(sessionIncarnations(session), GitError);
  renameSync(`${object}.away`, object);
  assert.equal((await sessionIncarnations(session)).at(B, "x"), `ext:${A}:x`);
});
