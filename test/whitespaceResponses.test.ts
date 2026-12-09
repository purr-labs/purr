// Every hidden diff response derives from the shown diff (design 2026-12-09
// §§3.5, 4.1): the single-path, batch and commit diff responses agree on each
// file outcome, and the review view on which files have nothing to review.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import type {
  DiffBulkPayload,
  DiffFile,
  DiffResponse,
  DiffShapePayload,
  SearchResponse,
} from "@purr/api-types";
import { shapeOf } from "../src/review.ts";
import { shapeRows } from "../web/src/lib/sectionEstimate.ts";
import { json } from "./helpers/mergeRouteFixture.ts";
import { scenario, type Commit, type Scenario } from "./helpers/reviewScenario.ts";

const lines = (items: readonly string[]): string => `${items.join("\n")}\n`;

const SIX = ["one", "two", "three", "four", "five", "six"];

const BASE = {
  // Code wrapped in a new block: two added lines remain.
  "reduced.ts": lines(["function f() {", "  a();", "  b();", "}"]),
  // A re-indent only: nothing remains.
  "emptied.ts": lines(["function g() {", "  a();", "  b();", "}"]),
  // Whitespace-only, but the shown diff's anchors split it: it stays.
  "split.ts": lines(["x", " x"]),
  "bin.dat": "a\0b",
  "gone.txt": "",
  // Renamed unchanged: kept with no hunks.
  "before.ts": lines(["const kept = 1;", "export { kept };"]),
  // Mode change alone: kept with no hunks.
  "run.sh": lines(["echo run"]),
  // Renamed with one line re-indented: kept with no hunks.
  "old.ts": lines([...SIX.slice(0, 5), "  six"]),
  // Renamed across the policy boundary, one line dedented: `eol` keeps it.
  "script.py": lines(["if x:", ...SIX.slice(0, 4), "    y()"]),
};

const HEAD: Commit = {
  "reduced.ts": lines(["function f() {", "  if (x) {", "    a();", "    b();", "  }", "}"]),
  "emptied.ts": lines(["function g() {", "    a();", "    b();", "}"]),
  "split.ts": lines([" x", "  x"]),
  "bin.dat": "a\0c",
  "gone.txt": null,
  "before.ts": null,
  "after.ts": lines(["const kept = 1;", "export { kept };"]),
  "run.sh": { chmod: "+x" },
  "old.ts": null,
  "new.ts": lines(SIX),
  "script.py": null,
  "script.txt": lines(["if x:", ...SIX.slice(0, 4), "y()"]),
};

interface Expected {
  files: number;
  additions: number;
  deletions: number;
  whitespaceOnly: boolean;
  whitespace?: DiffFile["whitespace"];
}

/** Each requested path's hidden diff, by what the derivation does to it. */
const EXPECTED: Record<string, Expected> = {
  "reduced.ts": {
    files: 1,
    additions: 2,
    deletions: 0,
    whitespaceOnly: false,
    whitespace: "hidden",
  },
  "emptied.ts": { files: 0, additions: 0, deletions: 0, whitespaceOnly: true },
  "split.ts": { files: 1, additions: 1, deletions: 1, whitespaceOnly: false, whitespace: "hidden" },
  "bin.dat": { files: 1, additions: 0, deletions: 0, whitespaceOnly: false, whitespace: "hidden" },
  "gone.txt": { files: 1, additions: 0, deletions: 0, whitespaceOnly: false, whitespace: "hidden" },
  "after.ts": { files: 1, additions: 0, deletions: 0, whitespaceOnly: false, whitespace: "hidden" },
  "run.sh": { files: 1, additions: 0, deletions: 0, whitespaceOnly: false, whitespace: "hidden" },
  "new.ts": { files: 1, additions: 0, deletions: 0, whitespaceOnly: false, whitespace: "hidden" },
  "script.txt": {
    files: 1,
    additions: 1,
    deletions: 1,
    whitespaceOnly: false,
    whitespace: "indentation",
  },
};

const summary = (diff: DiffResponse): Expected => {
  const file = diff.files[0];
  return {
    files: diff.files.length,
    additions: file?.additions ?? 0,
    deletions: file?.deletions ?? 0,
    whitespaceOnly: diff.whitespaceOnly,
    ...(file?.whitespace ? { whitespace: file.whitespace } : {}),
  };
};

const setUp = (t: TestContext): Promise<Scenario> => scenario(t, [BASE, HEAD]);

void test("single-path, batch and commit diffs agree on each hidden file outcome", async (t) => {
  const s = await setUp(t);
  const paths = Object.keys(EXPECTED);

  for (const path of paths) {
    const single = await fetch(`${s.pr}/diff?path=${encodeURIComponent(path)}&ws=hide`);
    assert.equal(single.status, 200, await single.clone().text());
    assert.deepEqual(summary(await json<DiffResponse>(single)), EXPECTED[path], `single ${path}`);

    const commit = await fetch(
      `${s.pr}/commit/diff?oid=${s.oids[1]}&path=${encodeURIComponent(path)}&ws=hide`,
    );
    assert.equal(commit.status, 200, await commit.clone().text());
    assert.deepEqual(summary(await json<DiffResponse>(commit)), EXPECTED[path], `commit ${path}`);
  }

  const bulk = await fetch(`${s.pr}/diff/bulk`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paths, ws: "hide" }),
  });
  assert.equal(bulk.status, 200, await bulk.clone().text());
  const { diffs } = await json<DiffBulkPayload>(bulk);
  paths.forEach((path, i) => {
    assert.deepEqual(summary(diffs[i]!), EXPECTED[path], `bulk ${path}`);
  });
});

void test("the review view has nothing to review exactly where the diff suppressed the file", async (t) => {
  const s = await setUp(t);
  await s.setMode("hidden");
  const files = (await s.session()).headFiles;
  const nothing = files.filter((f) => f.nothingToReview).map((f) => f.path);
  assert.deepEqual(nothing, ["emptied.ts"]);
});

void test("the hidden shape's folder estimate has the hidden pane's rows and headers", async (t) => {
  const old = Array.from({ length: 5000 }, (_, i) => `  line ${i}`);
  const next = old.map((l, i) => (i === 2500 ? "    CHANGED" : `  ${l}`));
  // A second file whose one shown hunk is whitespace-only: it drops entirely.
  const s = await scenario(t, [
    { "big.ts": lines(old), "drop.ts": lines(["a", "  b", "c"]) },
    { "big.ts": lines(next), "drop.ts": lines(["a", "b", "c"]) },
  ]);
  const shape = await json<DiffShapePayload>(await fetch(`${s.pr}/shape?ws=hide`));
  const pane = await json<DiffResponse>(await fetch(`${s.pr}/diff?ws=hide&context=3`));
  assert.deepEqual(
    shape.files.map((f) => [f.path, f.regions]),
    pane.files.map((f) => [f.path, shapeOf(f).regions]),
  );
  assert.deepEqual(
    shape.files.map((f) => f.path),
    ["big.ts"],
  );
  assert.deepEqual(shape.files[0]!.regions, [2501, 1, 2501, 1]);
  // The estimate the folder reserves before the diff loads, against the rows
  // and `@@` headers the pane then renders.
  shape.files.forEach((file, i) => {
    const hunks = pane.files[i]!.hunks;
    assert.deepEqual(shapeRows(file, 3, "unified"), {
      rows: hunks.reduce((sum, h) => sum + h.lines.length, 0),
      heads: hunks.length,
    });
  });
});

void test("a hidden context search reaches only the rows around a surviving change", async (t) => {
  const old = Array.from({ length: 40 }, (_, i) => `  row ${i + 1}`);
  const next = old.map((l, i) => (i === 19 ? "    CHANGED" : `  ${l}`));
  const s = await scenario(t, [{ "a.ts": lines(old) }, { "a.ts": lines(next) }]);
  const hits = async (q: string, ws: string) =>
    (
      await json<SearchResponse>(
        await fetch(`${s.pr}/search?q=${encodeURIComponent(q)}&mode=context&ctx=2&ws=${ws}`),
      )
    ).results.map((r) => r.line);
  assert.deepEqual(await hits("row 18", "hide"), [18], "inside the radius");
  assert.deepEqual(await hits("row 15", "hide"), [], "outside the radius");
  assert.ok((await hits("row 15", "show")).length > 0, "a change with whitespace shown");
});

/** A path's hidden diff through the single-path, commit and batch reads. */
const threeReads = async (s: Scenario, path: string): Promise<DiffResponse[]> => {
  const single = await json<DiffResponse>(
    await fetch(`${s.pr}/diff?path=${encodeURIComponent(path)}&ws=hide`),
  );
  const commit = await json<DiffResponse>(
    await fetch(`${s.pr}/commit/diff?oid=${s.oids[1]}&path=${encodeURIComponent(path)}&ws=hide`),
  );
  const bulk = await fetch(`${s.pr}/diff/bulk`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ paths: [path], ws: "hide" }),
  });
  const { diffs } = await json<DiffBulkPayload>(bulk);
  return [single, commit, diffs[0]!];
};

// Each in its own revision pair: an empty deletion and an empty creation in
// one diff pair as a rename.
for (const [name, commits, path, expected] of [
  [
    "an empty file's deletion",
    [{ "gone.txt": "" }, { "gone.txt": null, "other.txt": "x\n" }],
    "gone.txt",
    { status: "removed", oldPath: "gone.txt", path: null },
  ],
  [
    "an empty file's creation",
    [{ "other.txt": "x\n" }, { "born.txt": "" }],
    "born.txt",
    { status: "added", oldPath: null, path: "born.txt" },
  ],
] as const) {
  void test(`${name} keeps its entry, with no hunks, in every read`, async (t) => {
    const s = await scenario(t, [...commits]);
    for (const diff of await threeReads(s, path)) {
      assert.equal(diff.whitespaceOnly, false);
      assert.equal(diff.files.length, 1);
      const [file] = diff.files;
      assert.deepEqual(
        { status: file!.status, oldPath: file!.oldPath, path: file!.path },
        expected,
      );
      assert.deepEqual(file!.hunks, []);
    }
  });
}
