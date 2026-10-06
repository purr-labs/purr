import { test } from "node:test";
import assert from "node:assert/strict";
import type { DiffFile, DiffLine } from "@purr/api-types";

import { realChangesOf, realignHidden } from "../src/whitespaceAlign.ts";

const ctx = (oldNumber: number, newNumber: number, text: string): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text,
});
const add = (newNumber: number, text: string): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber,
  text,
});
const del = (oldNumber: number, text: string): DiffLine => ({
  type: "del",
  oldNumber,
  newNumber: null,
  text,
});

const fileOf = (lines: DiffLine[]): DiffFile => ({
  oldPath: "a.ts",
  path: "a.ts",
  oldBlob: "1",
  newBlob: "2",
  status: "modified",
  binary: false,
  hunks: [{ header: "", oldStart: 1, newStart: 1, lines }],
  displayPath: "a.ts",
  additions: lines.filter((line) => line.type === "add").length,
  deletions: lines.filter((line) => line.type === "del").length,
  whitespace: "hidden",
});

const rows = (file: DiffFile) =>
  file.hunks[0]!.lines.map((line) => [line.type, line.oldNumber, line.newNumber, line.text]);

/** The rows marked outside review, as [type, number on their side]. */
const outside = (file: DiffFile) =>
  file.hunks.flatMap((hunk) =>
    hunk.lines.flatMap((line) =>
      line.outsideReview
        ? [[line.type, line.type === "add" ? line.newNumber : line.oldNumber]]
        : [],
    ),
  );

void test("an add slides back onto the real add through equal context rows", () => {
  const hidden = fileOf([ctx(1, 1, "a"), ctx(2, 2, "    }"), add(3, "  }"), ctx(3, 4, "b")]);
  const real = realChangesOf(fileOf([add(2, "    }")]));
  assert.deepEqual(rows(realignHidden(hidden, real, "hidden")), [
    ["context", 1, 1, "a"],
    ["add", null, 2, "    }"],
    ["context", 2, 3, "  }"],
    ["context", 3, 4, "b"],
  ]);
});

void test("an add slides forward onto the real add", () => {
  const hidden = fileOf([add(1, "  }"), ctx(1, 2, "    }"), ctx(2, 3, "b")]);
  const real = realChangesOf(fileOf([add(2, "    }")]));
  assert.deepEqual(rows(realignHidden(hidden, real, "hidden")), [
    ["context", 1, 1, "  }"],
    ["add", null, 2, "    }"],
    ["context", 2, 3, "b"],
  ]);
});

void test("a removal slides onto the real removal and takes its old text", () => {
  // Old: `    }` (1), `  }` (2); new: `  }` (1). -w removes old 2; the real diff removes old 1.
  const hidden = fileOf([ctx(1, 1, "  }"), del(2, "  }"), ctx(3, 2, "b")]);
  const real = realChangesOf(fileOf([del(1, "    }")]));
  assert.deepEqual(rows(realignHidden(hidden, real, "hidden")), [
    ["del", 1, null, "    }"],
    ["context", 2, 1, "  }"],
    ["context", 3, 2, "b"],
  ]);
});

void test("a change no re-pick can place stays, marked outside review", () => {
  // Across another change, or through a row that differs, no move keeps the
  // pairing: the stray stays where git put it and says review leaves it out.
  const crossing = fileOf([ctx(1, 1, "}"), del(2, "x"), add(2, "}")]);
  const across = realignHidden(
    crossing,
    realChangesOf(fileOf([del(2, "x"), add(1, "}")])),
    "hidden",
  );
  assert.deepEqual(rows(across), rows(crossing));
  assert.deepEqual(outside(across), [["add", 2]]);
  const differs = fileOf([ctx(1, 1, "}"), ctx(2, 2, "y"), add(3, "}")]);
  assert.deepEqual(
    outside(realignHidden(differs, realChangesOf(fileOf([add(1, "}")])), "hidden")),
    [["add", 3]],
  );
});

void test("one run that cannot be re-picked leaves the others re-picked", () => {
  const file: DiffFile = {
    ...fileOf([]),
    hunks: [
      {
        header: "",
        oldStart: 1,
        newStart: 1,
        lines: [ctx(1, 1, "s"), ctx(2, 2, "    }"), add(3, "  }")],
      },
      {
        header: "",
        oldStart: 10,
        newStart: 11,
        lines: [ctx(10, 11, "a"), ctx(11, 12, "b"), add(13, "a")],
      },
    ],
  };
  const out = realignHidden(file, realChangesOf(fileOf([add(2, ""), add(11, "")])), "hidden");
  assert.deepEqual(rows(out), [
    ["context", 1, 1, "s"],
    ["add", null, 2, "    }"],
    ["context", 2, 3, "  }"],
  ]);
  assert.deepEqual(outside(out), [["add", 13]]);
});

void test("trailing-whitespace files compare only trailing whitespace away", () => {
  const hidden = fileOf([ctx(1, 1, "  x "), add(2, "  x")]);
  const real = realChangesOf(fileOf([add(1, "  x ")]));
  assert.deepEqual(rows(realignHidden(hidden, real, "indentation")), [
    ["add", null, 1, "  x "],
    ["context", 1, 2, "  x"],
  ]);
  const indented = fileOf([ctx(1, 1, "    x"), add(2, "  x")]);
  assert.deepEqual(
    outside(realignHidden(indented, realChangesOf(fileOf([add(1, "    x")])), "indentation")),
    [["add", 2]],
  );
});

void test("a file the real diff agrees with comes back as is", () => {
  const hidden = fileOf([ctx(1, 1, "a"), add(2, "b")]);
  assert.equal(realignHidden(hidden, realChangesOf(fileOf([add(2, "b")])), "hidden"), hidden);
});

void test("a stray moves past changes that stand and leaves whitespace-only changes hidden", () => {
  // Wrapping a body in `if (x) {`: -w calls the last `}` added; the real
  // diff re-adds the body (indented) and adds `  }` at 5. Only the stray
  // moves: the re-indented body stays context, as hiding whitespace means.
  const hidden = fileOf([
    ctx(1, 1, "function f() {"),
    add(2, "  if (x) {"),
    ctx(2, 3, "    a();"),
    ctx(3, 4, "    b();"),
    ctx(4, 5, "  }"),
    add(6, "}"),
  ]);
  const real = realChangesOf(
    fileOf([del(2, "  a();"), del(3, "  b();"), add(2, ""), add(3, ""), add(4, ""), add(5, "")]),
  );
  assert.deepEqual(rows(realignHidden(hidden, real, "hidden")), [
    ["context", 1, 1, "function f() {"],
    ["add", null, 2, "  if (x) {"],
    ["context", 2, 3, "    a();"],
    ["context", 3, 4, "    b();"],
    ["add", null, 5, "  }"],
    ["context", 4, 6, "}"],
  ]);
});

void test("identical insertions and repeated blocks move together", () => {
  // Two `    }` added above `  }`: -w adds new 3 and 4, the real diff 2 and 3.
  const twice = fileOf([
    ctx(1, 1, "s"),
    ctx(2, 2, "    }"),
    add(3, "    }"),
    add(4, "  }"),
    ctx(3, 5, "e"),
  ]);
  assert.deepEqual(
    rows(realignHidden(twice, realChangesOf(fileOf([add(2, ""), add(3, "")])), "hidden")),
    [
      ["context", 1, 1, "s"],
      ["add", null, 2, "    }"],
      ["add", null, 3, "    }"],
      ["context", 2, 4, "  }"],
      ["context", 3, 5, "e"],
    ],
  );
  // `    a` `    b` added above `  a` `  b`.
  const block = fileOf([
    ctx(1, 1, "s"),
    ctx(2, 2, "    a"),
    ctx(3, 3, "    b"),
    add(4, "  a"),
    add(5, "  b"),
    ctx(4, 6, "e"),
  ]);
  assert.deepEqual(
    rows(realignHidden(block, realChangesOf(fileOf([add(2, ""), add(3, "")])), "hidden")),
    [
      ["context", 1, 1, "s"],
      ["add", null, 2, "    a"],
      ["add", null, 3, "    b"],
      ["context", 2, 4, "  a"],
      ["context", 3, 5, "  b"],
      ["context", 4, 6, "e"],
    ],
  );
});
