import { test } from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./helpers/reviewScenario.ts";
import { sessionFor } from "./helpers/prServer.ts";
import { changedLinesOf, scopeDiffLoad, scopeRevs } from "../src/marks.ts";
import { flakyGit } from "./helpers/flakyGit.ts";
import { diffFor, shapeFor } from "../src/review.ts";
import { resolvedScope } from "../src/scopeResolver.ts";
import { searchSourcesFor } from "../src/diffSearch.ts";
import { installGitCallSpy } from "./helpers/gitSpy.ts";
import { EXTRACTION_AFTER, EXTRACTION_BEFORE, text } from "./helpers/extractionFixture.ts";

const empty = () => ({ collapsed: [], notes: [], marks: [], acks: [] });

const key = (f: { oldPath: string | null; path: string | null }) => `${f.oldPath}\0${f.path}`;

void test("the hidden scope diff keeps every real file, with hidden hunks", async (t) => {
  const s = await scenario(t, [
    {
      "ind.ts": "a\n  b\n",
      "eof.ts": "x",
      "real.ts": "one\n",
      "r.ts": "k1\nk2\nk3\nk4\nk5\nk6\nk7\nk8\n",
      "a.py": "if x:\n    y\n",
    },
    {
      "ind.ts": "a\n    b\n",
      "eof.ts": "x\n",
      "real.ts": "two\n",
      "r.ts": null,
      "s.ts": "k1\nk2  \nk3\nk4\nk5\nk6\nk7\nk8\n", // verified: R080, no -w hunks
      "a.py": "if x:\ny\n",
    },
  ]);
  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const real = await scopeDiffLoad(session, revs, "shown");
  const hidden = await scopeDiffLoad(session, revs, "hidden");
  assert.equal(hidden.cached, true);
  const hidden2 = await scopeDiffLoad(session, revs, "hidden");
  assert.equal(hidden2.files, hidden.files);
  assert.deepEqual(hidden.files.map(key).toSorted(), real.files.map(key).toSorted());
  const by = (path: string) => hidden.files.find((f) => (f.path ?? f.oldPath) === path)!;
  assert.equal(by("ind.ts").hunks.length, 0); // indentation only
  assert.equal(by("eof.ts").hunks.length, 0); // EOF newline only
  assert.equal(by("s.ts").oldPath, "r.ts"); // the rename stays paired
  assert.equal(by("s.ts").hunks.length, 0);
  assert.deepEqual([...changedLinesOf(by("real.ts")).add], [1]);
  // indentation is syntax in .py: the dedent stays a change
  assert.deepEqual([...changedLinesOf(by("a.py")).add], [2]);
});

void test("a rename crossing whitespace-significance sides pairs without error", async (t) => {
  const baseLines = Array.from({ length: 8 }, (_, i) => `line${i + 1}\n`).join("");
  const headLines = Array.from({ length: 8 }, (_, i) =>
    i === 1 ? "line2  \n" : `line${i + 1}\n`,
  ).join("");
  const s = await scenario(t, [
    {
      "old.py": baseLines,
    },
    {
      "old.py": null,
      "new.ts": headLines,
    },
  ]);
  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const real = await scopeDiffLoad(session, revs, "shown");
  const hidden = await scopeDiffLoad(session, revs, "hidden");
  const realRenamed = real.files.find((f) => f.path === "new.ts");
  const hiddenRenamed = hidden.files.find((f) => f.path === "new.ts");
  assert.equal(realRenamed?.oldPath, "old.py");
  assert.equal(hiddenRenamed?.oldPath, "old.py");
  assert.equal(hiddenRenamed?.hunks.length, 0); // trailing space only
});

void test("a cold hidden scope load runs git diff once", async (t) => {
  const s = await scenario(t, [{ "a.ts": "a\n  b\n" }, { "a.ts": "a\n    b\nc\n" }]);
  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const diffs = installGitCallSpy(t, `*" diff "*`);
  const hidden = await scopeDiffLoad(session, revs, "hidden");
  assert.equal(hidden.cached, true);
  assert.equal(diffs.count(), 1);
  // The shown load it derived from is the cached one.
  assert.equal((await scopeDiffLoad(session, revs, "shown")).cached, true);
  assert.equal(diffs.count(), 1);
});

void test("a failed shown load leaves the hidden overlay uncached and fails hidden search alike", async (t) => {
  const s = await scenario(t, [{ "a.ts": "a\n" }, { "a.ts": "a \nb\n" }]);
  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const scope = await resolvedScope(session, "head");
  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ *" });
  gits.fail();

  const hidden = await scopeDiffLoad(session, revs, "hidden");
  assert.equal(hidden.cached, false);
  assert.deepEqual(hidden.files, []);
  for (const ws of [false, true]) {
    await assert.rejects(searchSourcesFor(session, scope, ws).changedFiles(), /git diff failed/);
  }

  gits.heal();
  const recovered = await scopeDiffLoad(session, revs, "hidden");
  assert.equal(recovered.cached, true);
  assert.deepEqual([...changedLinesOf(recovered.files[0]!).add], [2]);
});

/** Each file's changed lines, keyed by path. */
const changedByPath = (files: readonly Parameters<typeof changedLinesOf>[0][]) =>
  Object.fromEntries(
    files.map((f) => {
      const { add, del } = changedLinesOf(f);
      return [f.path ?? f.oldPath, { add: [...add], del: [...del] }];
    }),
  );

void test("the hidden overlay changes the lines the hidden pane shows at context 3", async (t) => {
  const s = await scenario(t, [
    { "x.txt": "x\n".repeat(512), "run.ts": text(EXTRACTION_BEFORE) },
    { "x.txt": "x\n".repeat(513), "run.ts": text(EXTRACTION_AFTER) },
  ]);
  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const scope = await resolvedScope(session, "head");
  const overlay = await scopeDiffLoad(session, revs, "hidden");
  const pane = await diffFor(session, { scope, context: 3, ignoreWhitespace: true });
  assert.deepEqual(changedByPath(overlay.files), changedByPath(pane.files));
  assert.deepEqual(changedByPath(overlay.files)["x.txt"], { add: [513], del: [] });
});

void test("the hidden overlay, the shown load and both shapes of a cold scope share one git diff", async (t) => {
  const s = await scenario(t, [{ "a.ts": "a\n  b\n" }, { "a.ts": "a\n    b\nc\n" }]);
  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const scope = await resolvedScope(session, "head");
  const diffs = installGitCallSpy(t, `*" diff "*`);
  // Concurrent cold reads join one load.
  const [shown, hidden] = await Promise.all([
    scopeDiffLoad(session, revs, "shown"),
    scopeDiffLoad(session, revs, "hidden"),
  ]);
  assert.equal(shown.cached && hidden.cached, true);
  const shapes = await Promise.all([
    shapeFor(session, { scope, ignoreWhitespace: true }),
    shapeFor(session, { scope, ignoreWhitespace: false }),
  ]);
  assert.deepEqual(
    shapes.map((sh) => sh.files.map((f) => f.regions)),
    [[[2, 0, 3, 1]], [[2, 1, 2, 2]]],
  );
  assert.equal(diffs.count(), 1);
});

void test("the overlay marks the files the hidden pane leaves out", async (t) => {
  const s = await scenario(t, [
    { "ws.ts": "a\n  b\n", "real.ts": "one\n" },
    { "ws.ts": "a\n    b\n", "real.ts": "two\n" },
  ]);
  const session = sessionFor(s.root, s.oids, empty());
  const revs = await scopeRevs(session, "head");
  const overlay = await scopeDiffLoad(session, revs, "hidden");
  assert.deepEqual(
    overlay.files.map((f) => [f.path, f.suppressed === true]),
    [
      ["real.ts", false],
      ["ws.ts", true],
    ],
  );
});
