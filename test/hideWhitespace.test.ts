// The hide-whitespace view derived from the shown diff (design 2026-12-09
// §§2–3): fixtures, each a real `git diff` parsed by `git.parseDiff`.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DiffFile, DiffHunk } from "@purr/api-types";
import * as git from "../src/git.ts";
import { comparisonKey, type WhitespacePolicy } from "../src/blockPairs.ts";
import { hideWhitespace } from "../src/hideWhitespace.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { EXTRACTION_AFTER, EXTRACTION_BEFORE } from "./helpers/extractionFixture.ts";

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A repository with one commit per entry of `trees` (path → content, null deletes). */
const repo = (
  t: TestContext,
  trees: Record<string, string | null>[],
): { root: string; oids: string[] } => {
  const root = tmpDir(t, "purr-hide-ws-");
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  const oids = trees.map((tree, i) => {
    for (const [path, text] of Object.entries(tree)) {
      if (text === null) sh(root, "rm", "-q", path);
      else writeFileSync(join(root, path), text);
    }
    sh(root, "add", "-A");
    sh(root, "commit", "-q", "--allow-empty", "-m", `c${i}`);
    return sh(root, "rev-parse", "HEAD");
  });
  return { root, oids };
};

/** The shown diff of `path` from `before` to `after`, at `context`. */
const shownFile = async (
  t: TestContext,
  before: string,
  after: string,
  context = 3,
  path = "a.txt",
): Promise<DiffFile> => {
  const { root, oids } = repo(t, [{ [path]: before }, { [path]: after }]);
  const raw = await git.rawDiffOrNull({ base: oids[0]!, head: oids[1]!, context, dir: root });
  const [file] = git.parseDiff(raw ?? "");
  assert.ok(file, "the shown diff has the file");
  return file;
};

const lines = (items: readonly string[], finalNewline = true): string =>
  items.join("\n") + (finalNewline ? "\n" : "");

type Row = [string, number | null];
/** The changed rows: `[type, line]`, a deletion by its old number, an addition by its new one. */
const changed = (file: DiffFile | null): Row[] =>
  (file?.hunks ?? []).flatMap((h) =>
    h.lines
      .filter((l) => l.type === "add" || l.type === "del")
      .map((l): Row => [l.type, l.type === "add" ? l.newNumber : l.oldNumber]),
  );

/** Each hunk's rows as `type:old:new:text`, meta rows as `meta:text`. */
const rows = (hunk: DiffHunk): string[] =>
  hunk.lines.map((l) =>
    l.type === "meta"
      ? `meta:${l.text}`
      : `${l.type}:${l.oldNumber ?? "-"}:${l.newNumber ?? "-"}:${l.text}`,
  );

/** Starts and line numbers agree: each side numbers on from its start, one row at a time. */
const assertNumbered = (hunk: DiffHunk): void => {
  const olds = hunk.lines.map((l) => l.oldNumber).filter((n): n is number => n !== null);
  const news = hunk.lines.map((l) => l.newNumber).filter((n): n is number => n !== null);
  olds.forEach((n, i) => assert.equal(n, hunk.oldStart + i, "old side numbered from oldStart"));
  news.forEach((n, i) => assert.equal(n, hunk.newStart + i, "new side numbered from newStart"));
};

const hide = (file: DiffFile, context = 3, policy: WhitespacePolicy = "all") =>
  hideWhitespace(file, policy, context);

void test("comparison keys follow git's whitespace, not JavaScript's", () => {
  assert.equal(comparisonKey(" \ta b\r", "all"), comparisonKey("ab", "all"));
  assert.notEqual(comparisonKey("a b", "all"), comparisonKey("ab", "all"));
  assert.notEqual(comparisonKey("a\fb", "all"), comparisonKey("ab", "all"));
  assert.notEqual(comparisonKey("a\vb", "all"), comparisonKey("ab", "all"));
  assert.equal(comparisonKey("  a  \r", "eol"), comparisonKey("  a", "eol"));
  assert.notEqual(comparisonKey("  a", "eol"), comparisonKey("a", "eol"));
  assert.equal(comparisonKey("a�", "all"), null);
});

void test("a loop extracted into a helper above its caller keeps the shown alignment", async (t) => {
  const before = lines(EXTRACTION_BEFORE);
  const after = lines(EXTRACTION_AFTER);
  const shown = await shownFile(t, before, after);
  const hidden = hide(shown);
  assert.deepEqual(changed(hidden.file), changed(shown));
  assert.equal(hidden.outcome, "unchanged");
});

void test("code wrapped in a new block reads as the new lines only", async (t) => {
  const shown = await shownFile(
    t,
    lines(["function f() {", "  a();", "  b();", "}"]),
    lines(["function f() {", "  if (x) {", "    a();", "    b();", "  }", "}"]),
  );
  const hidden = hide(shown);
  assert.equal(hidden.outcome, "reduced");
  assert.deepEqual(changed(hidden.file), [
    ["add", 2],
    ["add", 5],
  ]);
  assert.deepEqual(rows(hidden.file!.hunks[0]!), [
    "context:1:1:function f() {",
    "add:-:2:  if (x) {",
    "context:2:3:    a();",
    "context:3:4:    b();",
    "add:-:5:  }",
    "context:4:6:}",
  ]);
  assert.equal(hidden.file!.additions, 2);
  assert.equal(hidden.file!.deletions, 0);
  assert.equal(hidden.file!.whitespace, "hidden");
});

void test("a re-indented line shown as context keeps its old side's own text", async (t) => {
  const shown = await shownFile(
    t,
    lines(["function f() {", "  a();", "  b();", "}"]),
    lines(["function f() {", "  if (x) {", "    a();", "    b();", "  }", "}"]),
  );
  const hidden = hide(shown);
  const context = hidden.file!.hunks[0]!.lines.filter((l) => l.type === "context");
  // The old side shows (and marks, finds, selects in) its own indentation.
  assert.deepEqual(
    context.map((l) => [l.text, l.oldText]),
    [
      ["function f() {", undefined],
      ["    a();", "  a();"],
      ["    b();", "  b();"],
      ["}", undefined],
    ],
  );
});

void test("the re-indented lines a cut leaves out carry their old text on the file", async (t) => {
  const old = Array.from({ length: 40 }, (_, i) => `  x${i + 1}`);
  const next = old.map((l, i) => (i === 19 ? "    CHANGED" : `  ${l}`));
  const hidden = hide(await shownFile(t, lines(old), lines(next)));
  const shownNumbers = new Set(hidden.file!.hunks.flatMap((h) => h.lines.map((l) => l.newNumber)));
  const paired = hidden.file!.pairedOldText!;
  // Every re-indented line outside the cut (new 1..16 and 24..40), by its
  // new number, with its old indentation; none the cut already shows.
  const expected = Array.from({ length: 40 }, (_, i) => i + 1).filter(
    (n) => n !== 20 && !shownNumbers.has(n),
  );
  assert.deepEqual(Object.keys(paired).map(Number), expected);
  assert.equal(paired[1], "  x1");
  assert.equal(paired[40], "  x40");
});

void test("a file with no re-indented line outside its hunks carries no old texts", async (t) => {
  const hidden = hide(await shownFile(t, lines(["a", "b"]), lines(["a", "B"])));
  assert.equal(hidden.file!.pairedOldText, undefined);
});

void test("a whitespace-only change the shown anchors split stays", async (t) => {
  const shown = await shownFile(t, lines(["x", " x"]), lines([" x", "  x"]));
  const hidden = hide(shown);
  assert.equal(hidden.outcome, "unchanged");
  assert.deepEqual(changed(hidden.file), changed(shown));
  assert.equal(hidden.file!.additions, 1);
  assert.equal(hidden.file!.deletions, 1);
});

void test("the all policy hides git's whitespace and keeps NBSP, form feed and vertical tab", async (t) => {
  const shown = await shownFile(
    t,
    lines(["a", "\tb", "c\r", "d e", "f\fg", "h\vi", "j"]),
    lines(["a", "    b", "c", "d e", "fg", "hi", "j"]),
  );
  const hidden = hide(shown);
  assert.deepEqual(changed(hidden.file), [
    ["del", 4],
    ["del", 5],
    ["del", 6],
    ["add", 4],
    ["add", 5],
    ["add", 6],
  ]);
});

void test("the eol policy keeps a dedent and hides trailing whitespace and CRLF", async (t) => {
  const shown = await shownFile(
    t,
    lines(["if x:", "    y()", "z  ", "w\r"]),
    lines(["if x:", "y()", "z", "w"]),
    3,
    "a.py",
  );
  const hidden = hide(shown, 3, "eol");
  assert.deepEqual(changed(hidden.file), [
    ["del", 2],
    ["add", 2],
  ]);
  assert.equal(hidden.file!.whitespace, "indentation");
});

void test("a line holding U+FFFD never pairs", async (t) => {
  const shown = await shownFile(t, lines(["a�"]), lines([" a�"]));
  const hidden = hide(shown);
  assert.equal(hidden.outcome, "unchanged");
  assert.deepEqual(changed(hidden.file), changed(shown));
});

void test("a missing final newline follows the new side of a pair", async (t) => {
  const head = ["1", "2"];
  const expected = (last: string[]) => [
    "context:1:1:1",
    "context:2:2:2",
    "del:3:-:3",
    "add:-:3:THREE",
    "context:4:4:4",
    "context:5:5:5",
    ...last,
  ];
  // Old side only: the pair is context, the marker goes with the old side.
  const oldOnly = await shownFile(
    t,
    lines([...head, "3", "4", "  5"], false),
    lines([...head, "THREE", "4", "5"]),
  );
  assert.deepEqual(rows(hide(oldOnly).file!.hunks[0]!), expected([]));
  // New side only: the marker follows the context row.
  const newOnly = await shownFile(
    t,
    lines([...head, "3", "4", "  5"]),
    lines([...head, "THREE", "4", "5"], false),
  );
  assert.deepEqual(
    rows(hide(newOnly).file!.hunks[0]!),
    expected(["meta:No newline at end of file"]),
  );
  // Both sides: the new side's marker stays.
  const both = await shownFile(
    t,
    lines([...head, "3", "4", "  5"], false),
    lines([...head, "THREE", "4", "5"], false),
  );
  assert.deepEqual(rows(hide(both).file!.hunks[0]!), expected(["meta:No newline at end of file"]));
});

void test("a re-indent and a final-newline difference alone suppress the file", async (t) => {
  const shown = await shownFile(t, lines(["1", "  2"], false), lines(["1", "2"]));
  const hidden = hide(shown);
  assert.equal(hidden.outcome, "emptied");
  assert.equal(hidden.file, null);
});

void test("a long re-indent around one real change cuts to the change and its context", async (t) => {
  const old = Array.from({ length: 40 }, (_, i) => `  x${i + 1}`);
  const next = old.map((l, i) => (i === 19 ? "    CHANGED" : `  ${l}`));
  const shown = await shownFile(t, lines(old), lines(next));
  const hidden = hide(shown);
  assert.equal(hidden.outcome, "reduced");
  assert.equal(hidden.file!.hunks.length, 1);
  const hunk = hidden.file!.hunks[0]!;
  assert.equal(hunk.lines.length, 8);
  assert.deepEqual(
    hunk.lines.map((l) => l.type),
    ["context", "context", "context", "del", "add", "context", "context", "context"],
  );
  assert.equal(hunk.oldStart, 17);
  assert.equal(hunk.newStart, 17);
  assertNumbered(hunk);
  assert.equal(hidden.file!.additions, 1);
  assert.equal(hidden.file!.deletions, 1);
});

/**
 * `line 1`…`line 4`, then a real change on line 5, `gap` re-indented lines,
 * and a real change after them, then `line 30`…: the shown diff is one hunk
 * starting at line 2, labelled `line 1` by git.
 */
const gapFixture = (gap: number): [string, string] => {
  const old: string[] = [];
  const next: string[] = [];
  for (let i = 1; i <= 4; i += 1) {
    old.push(`line ${i}`);
    next.push(`line ${i}`);
  }
  old.push("five");
  next.push("FIVE");
  for (let i = 0; i < gap; i += 1) {
    old.push(`  inner ${i}`);
    next.push(`    inner ${i}`);
  }
  old.push("last");
  next.push("LAST");
  for (let i = 30; i < 36; i += 1) {
    old.push(`line ${i}`);
    next.push(`line ${i}`);
  }
  return [lines(old), lines(next)];
};

void test("six context rows between two changes keep one hunk; seven split it", async (t) => {
  const six = await shownFile(t, ...gapFixture(6));
  assert.equal(six.hunks.length, 1);
  assert.equal(six.hunks[0]!.header, "line 1");
  const sixHidden = hide(six);
  assert.equal(sixHidden.file!.hunks.length, 1);
  assert.equal(sixHidden.file!.hunks[0]!.header, "line 1");
  sixHidden.file!.hunks.forEach(assertNumbered);

  const seven = await shownFile(t, ...gapFixture(7));
  assert.equal(seven.hunks.length, 1);
  const [first, second, ...rest] = hide(seven).file!.hunks;
  assert.equal(rest.length, 0);
  assert.equal(first!.oldStart, seven.hunks[0]!.oldStart);
  assert.equal(
    first!.header,
    "line 1",
    "the hunk that starts where the shown one did keeps its label",
  );
  assert.equal(second!.header, "", "a split-off hunk has no label");
  assertNumbered(first!);
  assertNumbered(second!);
});

void test("a first surviving hunk that starts later loses the shown label", async (t) => {
  const old = [
    "line 1",
    "line 2",
    "line 3",
    "line 4",
    "  a",
    "  b",
    "  c",
    "  d",
    "  e",
    "  f",
    "x",
    "line 12",
  ];
  const next = [
    "line 1",
    "line 2",
    "line 3",
    "line 4",
    "a",
    "b",
    "c",
    "d",
    "e",
    "f",
    "X",
    "line 12",
  ];
  const shown = await shownFile(t, lines(old), lines(next));
  assert.equal(shown.hunks[0]!.header, "line 1");
  const hunk = hide(shown).file!.hunks[0]!;
  assert.equal(hunk.oldStart, 8);
  assert.equal(hunk.header, "");
  assertNumbered(hunk);
});

void test("a hunk at the start of the file is numbered from line 1", async (t) => {
  const shown = await shownFile(
    t,
    lines(["  a", "b", "c", "d", "e", "f"]),
    lines(["a", "B", "c", "d", "e", "f"]),
  );
  const hunk = hide(shown).file!.hunks[0]!;
  assert.equal(hunk.oldStart, 1);
  assert.equal(hunk.newStart, 1);
  assertNumbered(hunk);
  assert.deepEqual(changed(hide(shown).file), [
    ["del", 2],
    ["add", 2],
  ]);
});

void test("files with no rows to pair come back as shown", async (t) => {
  // One diff per kind: an added and a removed empty file in one diff pair as a rename.
  const { root, oids } = repo(t, [
    { "bin.dat": "a\0b", "gone.txt": "", "old.txt": "same\ncontent\nhere\n", "mode.sh": "x\n" },
    { "bin.dat": "a\0c", "gone.txt": null },
    { "new.txt": "" },
  ]);
  sh(root, "mv", "old.txt", "moved.txt");
  sh(root, "update-index", "--chmod=+x", "mode.sh");
  sh(root, "commit", "-qm", "rename and mode");
  const head = sh(root, "rev-parse", "HEAD");
  const files: DiffFile[] = [];
  for (const [base, tip] of [
    [oids[0]!, oids[1]!],
    [oids[1]!, oids[2]!],
    [oids[2]!, head],
  ] as const) {
    files.push(...git.parseDiff((await git.rawDiffOrNull({ base, head: tip, dir: root })) ?? ""));
  }
  const byPath = (p: string) => files.find((f) => (f.path ?? f.oldPath) === p)!;
  for (const path of ["bin.dat", "new.txt", "gone.txt", "moved.txt", "mode.sh"]) {
    const shown = byPath(path);
    assert.ok(shown, path);
    const hidden = hide(shown);
    assert.equal(hidden.outcome, "unchanged", path);
    assert.deepEqual(hidden.file, { ...shown, whitespace: "hidden" }, path);
  }
});

void test("a rename whose edits are whitespace-only keeps its entry with no hunks", async (t) => {
  const { root, oids } = repo(t, [{ "old.txt": lines(["a", "b", "c", "d", "e", "  f"]) }]);
  sh(root, "mv", "old.txt", "new.txt");
  writeFileSync(join(root, "new.txt"), lines(["a", "b", "c", "d", "e", "f"]));
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "rename");
  const head = sh(root, "rev-parse", "HEAD");
  const [shown] = git.parseDiff(
    (await git.rawDiffOrNull({ base: oids[0]!, head, dir: root })) ?? "",
  );
  assert.equal(shown?.status, "renamed");
  const hidden = hide(shown);
  assert.equal(hidden.outcome, "emptied");
  assert.ok(hidden.file);
  assert.deepEqual(hidden.file.hunks, []);
  assert.equal(hidden.file.additions, 0);
  assert.equal(hidden.file.deletions, 0);
  assert.equal(hidden.file.path, "new.txt");
  assert.equal(hidden.file.oldPath, "old.txt");
});

void test("a block past the matcher's limits is returned as shown", async (t) => {
  const old = [
    ...Array.from({ length: 550 }, (_, i) => `old a${i}`),
    "  keep",
    ...Array.from({ length: 550 }, (_, i) => `old b${i}`),
  ];
  const next = [
    ...Array.from({ length: 550 }, (_, i) => `new a${i}`),
    "keep",
    ...Array.from({ length: 550 }, (_, i) => `new b${i}`),
  ];
  const shown = await shownFile(t, lines(old), lines(next));
  const hidden = hide(shown);
  assert.equal(hidden.outcome, "unchanged");
  assert.deepEqual(changed(hidden.file), changed(shown));
  assert.ok(changed(hidden.file).some(([type, n]) => type === "add" && n === 551));
});

/** A modified file with one hunk of `spec`, numbered from line 1 on both sides. */
const hunkFile = (spec: readonly ["context" | "del" | "add", string][]): DiffFile => {
  let oldNumber = 1;
  let newNumber = 1;
  const hunkLines = spec.map(([type, text]) => {
    const line = {
      type,
      oldNumber: type === "add" ? null : oldNumber,
      newNumber: type === "del" ? null : newNumber,
      text,
    };
    if (type !== "add") oldNumber += 1;
    if (type !== "del") newNumber += 1;
    return line;
  });
  return {
    path: "big.ts",
    oldPath: "big.ts",
    displayPath: "big.ts",
    status: "modified",
    binary: false,
    oldBlob: "1".repeat(40),
    newBlob: "2".repeat(40),
    oldMode: "100644",
    newMode: "100644",
    hunks: [{ header: "", oldStart: 1, newStart: 1, lines: hunkLines }],
    additions: hunkLines.filter((l) => l.type === "add").length,
    deletions: hunkLines.filter((l) => l.type === "del").length,
  };
};

void test("a block of a million added lines comes back as shown", () => {
  const added = Array.from({ length: 1_000_000 }, (_, i): ["add", string] => ["add", `l${i}`]);
  const shown = hunkFile(added);
  const hidden = hide(shown);
  assert.equal(hidden.outcome, "unchanged");
  assert.equal(hidden.file?.additions, 1_000_000);
  assert.equal(hidden.file?.hunks[0]?.lines.length, 1_000_000);
});

void test("one shown hunk splits into thousands of hidden hunks with their own starts", () => {
  // Each block: a real change and two re-indented lines, then one context row.
  // Shown, the single context rows keep one hunk; hidden at context 1, the
  // re-indented pairs become context and every block's change is its own hunk.
  const BLOCKS = 3_000;
  const spec: ["context" | "del" | "add", string][] = [];
  for (let i = 0; i < BLOCKS; i += 1) {
    spec.push(["del", `x${i}`], ["del", `  r${i}a`], ["del", `  r${i}b`]);
    spec.push(["add", `y${i}`], ["add", `    r${i}a`], ["add", `    r${i}b`]);
    spec.push(["context", `k${i}`]);
  }
  const file = hunkFile(spec);
  const shown = { ...file, hunks: [{ ...file.hunks[0]!, header: "label" }] };
  const hidden = hide(shown, 1);
  assert.equal(hidden.outcome, "reduced");
  const hunks = hidden.file!.hunks;
  assert.equal(hunks.length, BLOCKS);
  assert.equal(hidden.file!.additions, BLOCKS);
  assert.equal(hidden.file!.deletions, BLOCKS);
  hunks.forEach((hunk, i) => {
    // Block i holds old and new lines 4i+1..4i+4; hunk i opens on k(i-1).
    assert.equal(hunk.oldStart, i === 0 ? 1 : 4 * i, `old start of hunk ${i}`);
    assert.equal(hunk.newStart, i === 0 ? 1 : 4 * i, `new start of hunk ${i}`);
    assert.equal(hunk.header, i === 0 ? "label" : "", `label of hunk ${i}`);
    assertNumbered(hunk);
  });
});
