// What a rewrite of the PR's commits leaves of a review.

import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";

import type { ItemWrite, RemovalItem } from "@purr/api-types";
import { sessionOn, settledOn } from "../src/changedSinceReview.ts";
import { readCoverage } from "../src/coverage.ts";
import { blobContentOrNull, gitOrNull } from "../src/git.ts";
import { getBlobLineMap, unplacedReviewCount } from "../src/marks.ts";
import type { Session } from "../src/review.ts";
import { applyReviewWrite } from "../src/reviewWrites.ts";
import { replayed, versionOf } from "../src/savedReviews.ts";
import { ABSENT_BLOB, type SavedReview } from "../src/state.ts";
import { git, setup, signalOf, type Pr } from "./helpers/sinceReview.ts";
import { tmpDir } from "./helpers/tmp.ts";

const text = (...lines: string[]): string => `${lines.join("\n")}\n`;

void test("on the commits of before, a line whose removal was reviewed is settled, and no other", async (t) => {
  const pr = setup(t, "purr-saved-settled-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const c1 = pr.commit({ f: text("top", "const one = 1;", "const two = 2;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const c2 = pr.commit({ f: text("top", "const two = 2;", "end") });
  await pr.check(pr.at([base, c1, c2]), "f", c2);
  const c3 = pr.commit({ f: text("top", "end") });
  // The PR is another by now: nothing of the old commits is in it.
  pr.commit({ g: "x\n" });
  const now = pr.commit({ f: text("top", "const three = 3;", "end") });
  const commits = [c1, c2, c3].map((oid) => ({ oid }));
  const settled = await settledOn(sessionOn(pr.at([base, now]), { base, commits }));
  const markedAt = new Map(pr.state.marks.map((m) => [m.id, m.markedAt]));
  const lines = [...(settled ?? [])].map(([id, { gone }]) => [markedAt.get(id), [...gone]]);
  assert.deepEqual(lines, [[c1, [2]]]);
});

/** The blob of `path` at `rev`, or none. */
const blobAt = (pr: Pr, rev: string, path: string): string => {
  const [entry] = git(pr.root, "ls-tree", rev, "--", path).split("\t");
  return entry?.split(" ")[2] ?? ABSENT_BLOB;
};

/**
 * What a review of `path` at `reviewed`, compared with `from`, left when the PR became `head`.
 * `base` is what the PR was based on then.
 */
const savedAt = (
  pr: Pr,
  {
    base,
    from = base,
    reviewed,
    head,
  }: Record<"base" | "reviewed" | "head", string> & { from?: string },
  lines: { after?: [number, number][]; before?: [number, number][] },
  over: Partial<SavedReview> = {},
  path = "f",
): SavedReview => ({
  id: `saved-${reviewed}`,
  reviewedAt: reviewed,
  reviewedPath: path,
  path,
  identityAt: head,
  markedAt: head,
  after: { blob: blobAt(pr, reviewed, path), lines: lines.after ?? [] },
  before: { blob: blobAt(pr, from, path), lines: lines.before ?? [] },
  base: blobAt(pr, base, path),
  ...over,
});

/** The next commit goes on `rev`, as after a rewrite. */
const rewriteFrom = (pr: Pr, rev: string): void => {
  git(pr.root, "checkout", "-q", "--detach", rev);
};

const itemsIn = async (s: Session): Promise<RemovalItem[]> =>
  (await signalOf(s)).entries.flatMap(({ items }) => items);

const tick = async (s: Session, lines?: [number, number][]): Promise<void> => {
  const [entry] = (await signalOf(s)).entries;
  const [item] = entry!.items;
  const wanted: ItemWrite = {
    fileId: entry!.fileId,
    id: item!.id,
    version: item!.version,
    done: item!.done,
    ...(lines ? { lines } : {}),
    ...(item!.kind === "back" || item!.kind === "check" ? { at: item!.placements[0]!.key } : {}),
  };
  await applyReviewWrite(s, {
    scope: "head",
    expectedBase: s.base,
    expectedHead: s.head,
    changes: [],
    items: [wanted],
    mode: "shown",
  });
};

void test("lines a rewrite dropped are shown in a PR with no other review, and ticked in part", async (t) => {
  const pr = setup(t, "purr-saved-gone-");
  const base = pr.commit({ f: text("top", "mid", "end") }, "base");
  const reviewed = pr.commit({ f: text("top", "const one = 1;", "const two = 2;", "mid", "end") });
  rewriteFrom(pr, base);
  const head = pr.commit({ f: text("top", "mid", "end", "const three = 3;") });
  pr.state.saved = [savedAt(pr, { base, reviewed, head }, { after: [[2, 3]] })];
  const s = pr.at([base, head]);
  const { entries, outstanding } = await signalOf(s);
  assert.equal(entries.length, 1);
  assert.deepEqual(
    [entries[0]!.path, entries[0]!.headPath, entries[0]!.lines, entries[0]!.groups],
    ["f", "f", 2, []],
  );
  assert.equal(outstanding.get("f"), 2);
  const [item] = entries[0]!.items;
  assert.deepEqual([item!.kind, item!.count, item!.placements[0]!.headLine], ["removed", 2, 2]);
  await tick(s, [[1, 1]]);
  assert.equal((await itemsIn(s))[0]!.left, 1);
  await tick(s);
  assert.deepEqual(await itemsIn(s), []);
  assert.equal(await unplacedReviewCount(s), 0);
});

void test("a version the clone never had is read from its text", async (t) => {
  const pr = setup(t, "purr-saved-text-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const reviewed = pr.commit({ f: text("top", "const one = 1;", "end") });
  rewriteFrom(pr, base);
  const head = pr.commit({ f: text("top", "end", "const three = 3;") });
  const saved = savedAt(pr, { base, reviewed, head }, { after: [[2, 2]] });
  const version = await versionOf(saved.after.blob, pr.root);
  const file = `${pr.root}/.git/objects/${saved.after.blob.slice(0, 2)}/${saved.after.blob.slice(2)}`;
  rmSync(file, { force: true });
  pr.state.saved = [saved];
  assert.deepEqual(
    (await itemsIn(pr.at([base, head]))).map(({ kind }) => kind),
    ["unread"],
  );
  pr.state.versions = [version!];
  const s = pr.at([base, head]);
  // What was asked of the version before it was there says nothing any more.
  const [from, to] = [saved.after.blob, blobAt(pr, head, "f")];
  assert.equal((await getBlobLineMap(s, from, to, "f")).status, "absent");
  assert.equal((await itemsIn(s))[0]!.firstLine, "const one = 1;");
});

void test("a reviewed deletion that a rewrite brought back is asked for where it is", async (t) => {
  const pr = setup(t, "purr-saved-back-");
  const base = pr.commit({ f: text("top", "guard();", "run();", "end") }, "base");
  const reviewed = pr.commit({ f: text("top", "run();", "end") });
  rewriteFrom(pr, base);
  const back = pr.commit({ f: text("top", "guard();", "run();", "end", "more();") });
  pr.state.saved = [savedAt(pr, { base, reviewed, head: back }, { before: [[2, 2]] })];
  const s = pr.at([base, back]);
  const [item] = await itemsIn(s);
  assert.deepEqual([item!.kind, item!.placements[0]!.look], ["back", [[2, 2]]]);
  await tick(s);
  assert.deepEqual(await itemsIn(s), []);
  // Taken away again there is nothing to look at: All changes shows it as deleted.
  pr.state.marks = [];
  const gone = pr.commit({ f: text("top", "run();", "end", "more();") });
  assert.deepEqual(await itemsIn(pr.at([base, back, gone])), []);
});

void test("what the base brought since a saved review is not said to be back", async (t) => {
  const pr = setup(t, "purr-saved-base-");
  const base = pr.commit({ f: text("log();", "log();", "run();") }, "base");
  const reviewed = pr.commit({ f: text("log();", "run();") });
  rewriteFrom(pr, base);
  const newBase = pr.commit({ f: text("log();", "log();", "run();", "log();") });
  const head = pr.commit({ f: text("log();", "run();", "log();") });
  pr.state.saved = [savedAt(pr, { base, reviewed, head }, { before: [[1, 1]] })];
  assert.deepEqual(await itemsIn(pr.at([newBase, head])), []);
});

void test("the reviewed order undone by a rewritten base is still asked for", async (t) => {
  const pr = setup(t, "purr-saved-order-");
  const base = pr.commit({ f: text("transfer();", "authorize();", "transfer();") }, "base");
  const reviewed = pr.commit({ f: text("authorize();", "transfer();") });
  rewriteFrom(pr, base);
  const newBase = pr.commit({ f: text("transfer();", "authorize(user);") });
  const head = pr.commit({ g: "x\n" });
  pr.state.saved = [savedAt(pr, { base, reviewed, head }, { before: [[1, 1]] })];
  const [item] = await itemsIn(pr.at([newBase, head]));
  assert.deepEqual([item?.kind, item?.placements[0]?.look], ["check", [[2, 2]]]);
});

void test("a deleted line that the base rewrote, and head carries, is asked for", async (t) => {
  const pr = setup(t, "purr-saved-rewrite-");
  const base = pr.commit({ f: text("top", "charge(user);", "mid", "end") }, "base");
  const reviewed = pr.commit({ f: text("top", "mid", "end") });
  rewriteFrom(pr, base);
  const newBase = pr.commit({ f: text("top", "charge(user, fee);", "mid", "end") });
  const head = pr.commit({ f: text("top", "charge(user, fee);", "mid", "end", "more();") });
  pr.state.saved = [savedAt(pr, { base, reviewed, head }, { before: [[2, 2]] })];
  const [item] = await itemsIn(pr.at([newBase, head]));
  assert.deepEqual(item?.placements[0]?.look, [[2, 2]]);
});

void test("a saved review answers for nothing itself", async (t) => {
  const pr = setup(t, "purr-saved-passive-");
  const base = pr.commit({ f: text("top", "const one = 1;", "end") }, "base");
  const reviewed = pr.commit({ f: text("top", "end", "const two = 2;") });
  rewriteFrom(pr, base);
  // One review of now had the line; the saved one had it deleted.
  const c1 = pr.commit({ f: text("top", "const one = 1;", "const more = 1;", "end") });
  await pr.check(pr.at([base, c1]), "f");
  const c2 = pr.commit({ f: text("top", "const one = 1;", "end") });
  const s = pr.at([base, c1, c2]);
  const alone = await itemsIn(s);
  assert.equal(alone.length, 1);
  pr.state.saved = [
    savedAt(pr, { base, reviewed, head: c2 }, { after: [[3, 3]], before: [[2, 2]] }),
  ];
  const both = await itemsIn(pr.at([base, c1, c2]));
  assert.ok(both.some(({ firstLine }) => firstLine === "const more = 1;"));
});

void test("a deletion a saved review saw does not review that of the same version now", async (t) => {
  const pr = setup(t, "purr-saved-sameversion-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const lines = text("top", "const one = 1;", "end");
  const from = pr.commit({ f: lines });
  const reviewed = pr.commit({ f: text("top", "end", "x();") });
  rewriteFrom(pr, base);
  const c1 = pr.commit({ f: lines });
  await pr.check(pr.at([base, c1]), "f");
  const c2 = pr.commit({ f: text("top", "end", "y();") });
  pr.state.saved = [savedAt(pr, { base, from, reviewed, head: c2 }, { before: [[2, 2]] })];
  const items = await itemsIn(pr.at([base, c1, c2]));
  assert.deepEqual(
    items.map(({ kind, firstLine }) => [kind, firstLine]),
    [["removed", "const one = 1;"]],
  );
});

void test("each of two files that are one by now has its reviewed deletion back", async (t) => {
  const pr = setup(t, "purr-saved-joined-");
  const f = ["guard();", "run();", "lock();"];
  const base = pr.commit({ f: text(...f), g: text("lock();", "go();") }, "base");
  const reviewed = pr.commit({ f: text(...f.slice(1)), g: text("go();") });
  rewriteFrom(pr, base);
  const head = pr.commit({ f: text(...f, "go();"), g: null });
  pr.state.saved = ["f", "g"].map((path) =>
    savedAt(pr, { base, reviewed, head }, { before: [[1, 1]] }, { id: path, path: "f" }, path),
  );
  assert.deepEqual(
    (await itemsIn(pr.at([base, head]))).map(({ kind, firstLine }) => [kind, firstLine]),
    [
      ["back", "guard();"],
      ["check", "lock();"],
    ],
  );
});

void test("the removal of a saved line reviewed on the commits of now settles it", async (t) => {
  const pr = setup(t, "purr-saved-since-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const reviewed = pr.commit({ f: text("top", "const one = 1;", "end") });
  rewriteFrom(pr, base);
  const c1 = pr.commit({ f: text("top", "const one = 1;", "end", "const two = 2;") });
  const c2 = pr.commit({ f: text("top", "end", "const two = 2;") });
  const s = pr.at([base, c1, c2]);
  pr.state.saved = [savedAt(pr, { base, reviewed, head: c1 }, { after: [[2, 2]] })];
  assert.equal((await itemsIn(s)).length, 1);
  await pr.check(s, "f", c2);
  assert.deepEqual(await itemsIn(s), []);
});

void test("a file no commit has any more is a file of its own, whatever has its name", async (t) => {
  const pr = setup(t, "purr-saved-lost-");
  const base = pr.commit({ g: text("x") }, "base");
  const first = pr.commit({ f: text("const one = 1;", "shared();") });
  git(pr.root, "rm", "-q", "f");
  const second = pr.commit({ f: text("const two = 2;") });
  rewriteFrom(pr, base);
  const head = pr.commit({ g: text("x", "y") });
  const lost = (reviewed: string, lines: [number, number][]): SavedReview =>
    savedAt(pr, { base, reviewed, head }, { after: lines }, { identityAt: `lost:${reviewed}:f` });
  pr.state.saved = [lost(first, [[1, 2]]), lost(second, [[1, 1]])];
  const s = pr.at([base, head]);
  const { entries } = await signalOf(s);
  assert.deepEqual(
    entries.map(({ path, headPath, items }) => [path, headPath, items.map((i) => i.count)]),
    [
      ["f", null, [2]],
      ["f", null, [1]],
    ],
  );
  assert.notEqual(entries[0]!.fileId, entries[1]!.fileId);
  await tick(s, [[1, 1]]);
  const after = (await signalOf(s)).entries;
  assert.deepEqual(
    after.map(({ items }) => items.map(({ left }) => left)),
    [[1], [1]],
  );
  assert.equal(await unplacedReviewCount(s), 0);
  // A new file of the name: not reviewed by those ticks, and only what it lacks is still said.
  const again = pr.commit({ f: text("shared();", "const one = 1;") });
  const now = pr.at([base, head, again]);
  const left = (await signalOf(now)).entries;
  assert.deepEqual(
    left.map(({ items }) => items.map(({ firstLine }) => firstLine)),
    [["const two = 2;"]],
  );
  assert.equal((await readCoverage(now, undefined, "shown")).coverage.get("f")?.covered, 0);
});

void test("a file of the base that the PR deleted and restored has its reviewed deletion back", async (t) => {
  const pr = setup(t, "purr-saved-restored-");
  const base = pr.commit({ f: text("guard();", "run();"), g: "x\n" }, "base");
  const reviewed = pr.commit({ f: text("run();") });
  const saves = async (from: string, over: Partial<SavedReview>): Promise<RemovalItem[]> => {
    rewriteFrom(pr, from);
    git(pr.root, "rm", "-q", "f");
    const without = pr.commit({ g: "y\n" });
    const head = pr.commit({ f: text("guard();", "run();") });
    pr.state.saved = [savedAt(pr, { base, reviewed, head: without }, { before: [[1, 1]] }, over)];
    return itemsIn(pr.at([base, without, head]));
  };
  const [item] = await saves(base, { markedAt: base, identityAt: base });
  assert.deepEqual([item?.kind, item?.placements[0]?.look], ["back", [[1, 1]]]);
});

void test("a reviewed deletion back in a file that was gone in between is asked for", async (t) => {
  const pr = setup(t, "purr-deleted-restored-");
  const base = pr.commit({ f: text("guard();", "run();"), g: "x\n" }, "base");
  const c1 = pr.commit({ f: text("run();") });
  await pr.check(pr.at([base, c1]), "f");
  git(pr.root, "rm", "-q", "f");
  const c2 = pr.commit({ g: "y\n" });
  const c3 = pr.commit({ f: text("guard();", "run();") });
  const s = pr.at([base, c1, c2, c3]);
  const [item] = await itemsIn(s);
  assert.deepEqual([item?.kind, item?.placements[0]?.look], ["back", [[1, 1]]]);
  await tick(s);
  assert.deepEqual(await itemsIn(s), []);
});

void test("a line that the base has by now is not said to be removed: its deletion shows", async (t) => {
  const pr = setup(t, "purr-saved-in-base-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const reviewed = pr.commit({ f: text("top", "const one = 1;", "const two = 2;", "end") });
  rewriteFrom(pr, base);
  const newBase = pr.commit({ f: text("top", "const one = 1;", "end") });
  const head = pr.commit({ f: text("top", "end", "more();") });
  pr.state.saved = [savedAt(pr, { base, reviewed, head }, { after: [[2, 3]] })];
  const items = await itemsIn(pr.at([newBase, head]));
  assert.deepEqual(
    items.map(({ firstLine, count }) => [firstLine, count]),
    [["const two = 2;", 1]],
  );
  // The same for a file that the PR deleted and brought back: it has the place of the base's.
  rewriteFrom(pr, newBase);
  const without = pr.commit({ f: null });
  const back = pr.commit({ f: text("top", "end", "more();") });
  pr.state.saved = [savedAt(pr, { base, reviewed, head: newBase }, { after: [[2, 3]] })];
  assert.deepEqual(
    (await itemsIn(pr.at([newBase, without, back]))).map(({ firstLine }) => firstLine),
    ["const two = 2;"],
  );
});

void test("with the base of the review unknown, what the base brought is asked for", async (t) => {
  const pr = setup(t, "purr-saved-unknown-");
  const base = pr.commit({ f: text("run();", "end") }, "base");
  const reviewed = pr.commit({ f: text("run();", "end", "// note") });
  rewriteFrom(pr, base);
  const newBase = pr.commit({ f: text("guard(admin);", "run();", "end") });
  const head = pr.commit({ g: "x\n" });
  // Its base had `guard(user);`, which the review saw deleted.
  const from = pr.commit({ f: text("guard(user);", "run();", "end") });
  pr.state.saved = [
    savedAt(pr, { base, from, reviewed, head }, { before: [[1, 1]] }, { base: null }),
  ];
  const [item] = await itemsIn(pr.at([newBase, head]));
  assert.deepEqual([item?.kind, item?.placements[0]?.look], ["check", [[1, 1]]]);
});

void test("what a clone of the reader's own gets back stays out of it, and goes with the session", async (t) => {
  const pr = setup(t, "purr-saved-private-");
  const base = pr.commit({ f: text("top", "end") }, "base");
  const reviewed = pr.commit({ f: text("top", "const one = 1;", "end") });
  rewriteFrom(pr, base);
  const newBase = pr.commit({ f: text("top", "end", "// of the base") });
  const head = pr.commit({ f: text("top", "end", "// of the base", "const three = 3;") });
  const saved = savedAt(pr, { base, reviewed, head }, { after: [[2, 2]] });
  const objects = `${pr.root}/.git/objects`;
  const file = `${objects}/${saved.after.blob.slice(0, 2)}/${saved.after.blob.slice(2)}`;
  pr.state.versions = [(await versionOf(saved.after.blob, pr.root))!];
  rmSync(file, { force: true });
  pr.state.saved = [saved];
  const all = (): string[] => readdirSync(objects, { recursive: true }).map(String).toSorted();
  const before = all();
  const tmp = process.env.TMPDIR;
  const temporary = (process.env.TMPDIR = tmpDir(t, "purr-saved-tmp-"));
  t.after(() => {
    if (tmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmp;
  });
  const s = pr.at([newBase, head]);
  s.clone = { managed: false, history: "full" };
  assert.equal((await itemsIn(s))[0]!.firstLine, "const one = 1;");
  assert.deepEqual(all(), before);
  assert.equal(
    await blobContentOrNull(saved.after.blob, pr.root),
    text("top", "const one = 1;", "end"),
  );
  // Nothing that fetches or tidies up knows of it.
  assert.equal(
    await gitOrNull("-C", pr.root, "rev-parse", "--verify", `${saved.after.blob}^{blob}`),
    null,
  );
  assert.equal(readdirSync(temporary).length, 1);
  s.owner.scope.dispose();
  assert.equal(await blobContentOrNull(saved.after.blob, pr.root), null);
  assert.deepEqual(readdirSync(temporary), []);

  // A clone of purr's is where they go.
  const dir = `${tmpDir(t, "purr-saved-managed-")}/clone`;
  cpSync(pr.root, dir, { recursive: true });
  const own = { ...pr.at([newBase, head]), dir };
  own.clone = { managed: true, history: "full" };
  const isIn = (): boolean => existsSync(`${dir}/.git/objects/${file.slice(objects.length + 1)}`);
  assert.equal(isIn(), false);
  assert.equal((await itemsIn(own)).length, 1);
  assert.equal(isIn(), true);
});

void test("a version is read as it was reviewed when nothing says what the base brought since", async (t) => {
  const pr = setup(t, "purr-saved-replay-");
  const base = pr.commit({ f: text("top", "end"), b: "\0\n" }, "base");
  const reviewed = pr.commit({ f: text("top", "end", "more();"), b: "\0a\n" });
  const now = pr.commit({ f: text("of(base);", "top", "end"), b: "\0b\n" });
  const read = async (path: string, over: Partial<SavedReview> = {}): Promise<string> =>
    replayed(
      savedAt(pr, { base, reviewed, head: now }, {}, over, path),
      blobAt(pr, now, path),
      pr.root,
    );
  assert.equal(
    await blobContentOrNull(await read("f"), pr.root),
    text("of(base);", "top", "end", "more();"),
  );
  assert.equal(await read("f", { base: null }), blobAt(pr, reviewed, "f"));
  assert.equal(await read("b"), blobAt(pr, reviewed, "b"));
});
