import { test } from "node:test";
import assert from "node:assert/strict";
import type { BlobOutline, CodeMove, DiffLine, OutlineSymbol } from "@purr/api-types";
import {
  changedLeafCount,
  changedSymbols,
  correspond,
  extractChangeBlocks,
  findOutlineSymbol,
  firstChangedLine,
  hunkHiddenLeaves,
  hunkLabel,
  hunkLabelSegments,
  identifierAt,
  isFormattingOnlyHunk,
  symbolSegmentId,
  unchangedSymbols,
} from "@purr/symbols";

const sym = (
  kind: OutlineSymbol["kind"],
  name: string,
  startLine: number,
  endLine: number,
  children: OutlineSymbol[] = [],
  headerEndLine = startLine,
): OutlineSymbol => ({
  id: `${startLine}:${kind}:${name}`,
  kind,
  name,
  startLine,
  endLine,
  headerEndLine,
  children,
});

const outline = (symbols: OutlineSymbol[], blob = "b1", language = "typescript"): BlobOutline => ({
  blob,
  language,
  symbols,
});

const delRow = (oldNumber: number, text = ""): DiffLine => ({
  type: "del",
  oldNumber,
  newNumber: null,
  text,
});

const addRow = (newNumber: number, text = ""): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber,
  text,
});

const ctxRow = (oldNumber: number, newNumber: number, text = ""): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text,
});

void test("correspond matches symbols by kind+name path and sibling ordinal, and treats renames as removed+added", () => {
  const oldCls = sym("class", "ReviewScheduler", 1, 60, [
    sym("method", "pump", 10, 20),
    sym("method", "nextRunnable", 22, 30),
    sym("method", "overload", 32, 35),
    sym("method", "overload", 36, 40),
  ]);
  const newCls = sym("class", "ReviewScheduler", 1, 70, [
    sym("method", "nextRunnable", 10, 25),
    sym("method", "run", 27, 45),
    sym("method", "overload", 47, 50),
    sym("method", "overload", 52, 58),
  ]);

  const corr = correspond(outline([oldCls], "old"), outline([newCls], "new"));

  assert.equal(corr.oldToNew.get(oldCls), newCls);
  assert.equal(corr.oldToNew.get(oldCls.children[0]!), undefined, "pump was removed");
  assert.equal(corr.oldToNew.get(oldCls.children[1]!), newCls.children[0]!, "nextRunnable matched");
  assert.equal(
    corr.oldToNew.get(oldCls.children[2]!),
    newCls.children[2]!,
    "first overload matched first overload",
  );
  assert.equal(
    corr.oldToNew.get(oldCls.children[3]!),
    newCls.children[3]!,
    "second overload matched second overload",
  );

  assert.deepEqual(
    corr.removed.map((r) => r.symbol.name),
    ["pump"],
  );
  assert.deepEqual(
    corr.added.map((a) => a.symbol.name),
    ["run"],
  );
});

void test("hunkLabel: single method edit, sibling merge with removed+modified methods, and container blank-line subsumption", () => {
  const oldOutline = outline([
    sym("class", "ReviewScheduler", 1, 70, [
      sym("method", "pump", 28, 30),
      sym("method", "nextRunnable", 32, 36),
      sym("method", "run", 38, 57),
      sym("method", "backoff", 59, 63),
    ]),
  ]);
  const newOutline = outline([
    sym("class", "ReviewScheduler", 1, 75, [
      sym("method", "nextRunnable", 31, 36),
      sym("method", "run", 38, 68),
    ]),
  ]);

  // Hunk 1 from mockup: removes pump (28..30), touches blank line 31 inside class, modifies nextRunnable (32..35 -> 31..35)
  const hunk1Rows: DiffLine[] = [
    ctxRow(27, 30),
    delRow(28),
    delRow(29),
    delRow(30),
    delRow(31),
    delRow(32),
    addRow(31),
    addRow(32),
    ctxRow(33, 33),
  ];
  const label1 = hunkLabel(oldOutline, newOutline, hunk1Rows);
  assert.deepEqual(label1, [
    [
      { kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 1 },
      { kind: "method", name: "pump", side: "LEFT", startLine: 28 },
    ],
    [
      { kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 1 },
      { kind: "method", name: "nextRunnable", side: "RIGHT", startLine: 31 },
    ],
  ]);

  const segs1 = hunkLabelSegments(label1);
  assert.deepEqual(segs1, {
    ancestors: [{ kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 1 }],
    leaves: [
      { kind: "method", name: "pump", side: "LEFT", startLine: 28 },
      { kind: "method", name: "nextRunnable", side: "RIGHT", startLine: 31 },
    ],
    hiddenCount: 0,
  });

  // Hunk 2 from mockup: modifies run (RIGHT) and removes backoff (LEFT)
  const hunk2Rows: DiffLine[] = [
    ctxRow(47, 60),
    delRow(50),
    addRow(63),
    addRow(64),
    delRow(59),
    delRow(60),
    delRow(61),
    delRow(62),
    delRow(63),
  ];
  const label2 = hunkLabel(oldOutline, newOutline, hunk2Rows);
  assert.deepEqual(label2, [
    [
      { kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 1 },
      { kind: "method", name: "run", side: "RIGHT", startLine: 38 },
    ],
    [
      { kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 1 },
      { kind: "method", name: "backoff", side: "LEFT", startLine: 59 },
    ],
  ]);
});

void test("hunkLabel: newly added nested describe block stops at the added describe rather than descending into its inner it()", () => {
  const oldOutline = outline([
    sym("test", "ReviewScheduler", 6, 25, [
      sym("test", "retries", 7, 24, [sym("test", "first test", 8, 22)]),
    ]),
  ]);
  const newOutline = outline([
    sym("test", "ReviewScheduler", 6, 45, [
      sym("test", "retries", 7, 44, [
        sym("test", "first test", 8, 22),
        sym("test", "when the job is aborted", 24, 42, [
          sym("test", "gives up at once and reports the abort", 25, 41),
        ]),
      ]),
    ]),
  ]);

  const addedRows: DiffLine[] = [ctxRow(20, 20), ctxRow(21, 21), ctxRow(22, 22)];
  for (let line = 24; line <= 42; line++) {
    addedRows.push(addRow(line));
  }

  const label = hunkLabel(oldOutline, newOutline, addedRows);
  assert.deepEqual(label, [
    [
      { kind: "test", name: "ReviewScheduler", side: "RIGHT", startLine: 6 },
      { kind: "test", name: "retries", side: "RIGHT", startLine: 7 },
      { kind: "test", name: "when the job is aborted", side: "RIGHT", startLine: 24 },
    ],
  ]);

  // Editing a single line inside the already-existing inner it() block DOES descend to it()
  const editInnerRows: DiffLine[] = [ctxRow(29, 29), delRow(30), addRow(30), ctxRow(31, 31)];
  const innerLabel = hunkLabel(newOutline, newOutline, editInnerRows);
  assert.deepEqual(innerLabel, [
    [
      { kind: "test", name: "ReviewScheduler", side: "RIGHT", startLine: 6 },
      { kind: "test", name: "retries", side: "RIGHT", startLine: 7 },
      { kind: "test", name: "when the job is aborted", side: "RIGHT", startLine: 24 },
      {
        kind: "test",
        name: "gives up at once and reports the abort",
        side: "RIGHT",
        startLine: 25,
      },
    ],
  ]);
});

void test("hunkLabel: rows outside any symbol or empty outlines return []", () => {
  const out = outline([sym("function", "run", 10, 20)]);
  assert.deepEqual(hunkLabel(out, out, [addRow(2), delRow(3)]), []);
  assert.deepEqual(hunkLabel(null, null, [addRow(12)]), []);
  assert.deepEqual(hunkLabel(out, out, [ctxRow(12, 12)]), []);
});

void test("hunkLabel: top-level const object hunk and class field initializer hunk", () => {
  const oldOutline = outline([
    sym("constant", "DEFAULTS", 1, 6),
    sym("class", "JobScheduler", 8, 20, [
      sym("field", "busyPrs", 9, 13),
      sym("method", "run", 15, 19),
    ]),
  ]);
  const newOutline = outline([
    sym("constant", "DEFAULTS", 1, 7),
    sym("class", "JobScheduler", 9, 22, [
      sym("field", "busyPrs", 10, 15),
      sym("method", "run", 17, 21),
    ]),
  ]);

  const constHunkRows: DiffLine[] = [ctxRow(2, 2), delRow(3), addRow(3), addRow(4), ctxRow(4, 5)];
  const constLabel = hunkLabel(oldOutline, newOutline, constHunkRows);
  assert.deepEqual(constLabel, [
    [{ kind: "constant", name: "DEFAULTS", side: "RIGHT", startLine: 1 }],
  ]);
  assert.deepEqual(hunkLabelSegments(constLabel), {
    ancestors: [],
    leaves: [{ kind: "constant", name: "DEFAULTS", side: "RIGHT", startLine: 1 }],
    hiddenCount: 0,
  });

  const fieldHunkRows: DiffLine[] = [
    ctxRow(9, 10),
    delRow(11),
    addRow(12),
    addRow(13),
    ctxRow(12, 14),
  ];
  const fieldLabel = hunkLabel(oldOutline, newOutline, fieldHunkRows);
  assert.deepEqual(fieldLabel, [
    [
      { kind: "class", name: "JobScheduler", side: "RIGHT", startLine: 9 },
      { kind: "field", name: "busyPrs", side: "RIGHT", startLine: 10 },
    ],
  ]);
  assert.deepEqual(hunkLabelSegments(fieldLabel), {
    ancestors: [{ kind: "class", name: "JobScheduler", side: "RIGHT", startLine: 9 }],
    leaves: [{ kind: "field", name: "busyPrs", side: "RIGHT", startLine: 10 }],
    hiddenCount: 0,
  });
});

void test("hunkLabel: stops at enclosing symbol for same-line members and header-line parameter properties while labeling multiline enum members and standalone fields", () => {
  const sameLineOutline = outline([
    // enum Status { Active = 1, Disabled = 2 } on line 1
    sym(
      "enum",
      "Status",
      1,
      1,
      [sym("enumMember", "Active", 1, 1), sym("enumMember", "Disabled", 1, 1)],
      1,
    ),
    // multiline enum StatusMulti on lines 3..6
    sym(
      "enum",
      "StatusMulti",
      3,
      6,
      [sym("enumMember", "Active", 4, 4), sym("enumMember", "Disabled", 5, 5)],
      3,
    ),
    // class JobScheduler with standalone field on line 9 and compact constructor on line 10
    sym(
      "class",
      "JobScheduler",
      8,
      11,
      [
        sym("field", "busyPrs", 9, 9),
        sym("method", "constructor", 10, 10, [sym("field", "options", 10, 10)], 10),
      ],
      8,
    ),
  ]);

  // 1. One-line enum change -> Status (not Status › Active)
  assert.deepEqual(hunkLabel(sameLineOutline, sameLineOutline, [delRow(1), addRow(1)]), [
    [{ kind: "enum", name: "Status", side: "RIGHT", startLine: 1 }],
  ]);

  // 2. Compact one-line constructor body change -> JobScheduler › constructor (not options)
  assert.deepEqual(hunkLabel(sameLineOutline, sameLineOutline, [delRow(10), addRow(10)]), [
    [
      { kind: "class", name: "JobScheduler", side: "RIGHT", startLine: 8 },
      { kind: "method", name: "constructor", side: "RIGHT", startLine: 10 },
    ],
  ]);

  // 3. Multiline enum where only Disabled changed -> StatusMulti › Disabled
  assert.deepEqual(hunkLabel(sameLineOutline, sameLineOutline, [delRow(5), addRow(5)]), [
    [
      { kind: "enum", name: "StatusMulti", side: "RIGHT", startLine: 3 },
      { kind: "enumMember", name: "Disabled", side: "RIGHT", startLine: 5 },
    ],
  ]);

  // 4. Field initializer on its own line -> JobScheduler › busyPrs
  assert.deepEqual(hunkLabel(sameLineOutline, sameLineOutline, [delRow(9), addRow(9)]), [
    [
      { kind: "class", name: "JobScheduler", side: "RIGHT", startLine: 8 },
      { kind: "field", name: "busyPrs", side: "RIGHT", startLine: 9 },
    ],
  ]);
});

void test("hunkLabelSegments: qualifies non-sibling leaves by diverging container and caps sibling leaves at 3 with hiddenCount", () => {
  // Non-sibling paths: A › m1 and B › m2 -> A.m1, B.m2
  const nonSiblings = hunkLabelSegments([
    [
      { kind: "class", name: "A", side: "RIGHT", startLine: 1 },
      { kind: "method", name: "m1", side: "RIGHT", startLine: 5 },
    ],
    [
      { kind: "class", name: "B", side: "RIGHT", startLine: 20 },
      { kind: "method", name: "m2", side: "LEFT", startLine: 25 },
    ],
  ]);
  assert.deepEqual(nonSiblings, {
    ancestors: [],
    leaves: [
      { kind: "method", name: "A.m1", side: "RIGHT", startLine: 5 },
      { kind: "method", name: "B.m2", side: "LEFT", startLine: 25 },
    ],
    hiddenCount: 0,
  });

  // Non-sibling test paths: each test title quoted separately with " › "
  const nonSiblingTests = hunkLabelSegments([
    [
      { kind: "test", name: "suite a", side: "RIGHT", startLine: 1 },
      { kind: "test", name: "case 1", side: "RIGHT", startLine: 2 },
    ],
    [
      { kind: "test", name: "suite b", side: "RIGHT", startLine: 10 },
      { kind: "test", name: "case 2", side: "RIGHT", startLine: 11 },
    ],
  ]);
  assert.deepEqual(nonSiblingTests, {
    ancestors: [],
    leaves: [
      { kind: "test", name: '"suite a" › "case 1"', side: "RIGHT", startLine: 2 },
      { kind: "test", name: '"suite b" › "case 2"', side: "RIGHT", startLine: 11 },
    ],
    hiddenCount: 0,
  });

  // 12 sibling methods under ReviewScheduler -> first 3 leaves + hiddenCount: 9
  const twelvePaths = Array.from({ length: 12 }, (_, i) => [
    { kind: "class" as const, name: "ReviewScheduler", side: "RIGHT" as const, startLine: 1 },
    { kind: "method" as const, name: `m${i + 1}`, side: "RIGHT" as const, startLine: (i + 1) * 10 },
  ]);
  const capped = hunkLabelSegments(twelvePaths);
  assert.equal(capped.ancestors.length, 1);
  assert.equal(capped.ancestors[0]?.name, "ReviewScheduler");
  assert.deepEqual(
    capped.leaves.map((l) => l.name),
    ["m1", "m2", "m3"],
  );
  assert.equal(capped.hiddenCount, 9);
  assert.equal(hunkHiddenLeaves(twelvePaths).length, 9);
  assert.equal(hunkHiddenLeaves(twelvePaths)[0]?.name, "m4");
});

void test("hunkLabel & correspond performance: 20,000-line added file with 5,000 symbols labels under budget", () => {
  const children: OutlineSymbol[] = [];
  for (let i = 0; i < 4_999; i++) {
    const line = 2 + i * 4;
    children.push(sym("test", `case ${i}`, line, line + 3));
  }
  const bigNewOutline = outline([sym("test", "huge suite", 1, 20_000, children)]);
  const addedRows: DiffLine[] = Array.from({ length: 20_000 }, (_, i) => addRow(i + 1));

  // Warm correspondence once at file level, then measure 20,000-line added file hunkLabel + 10 hunk head labels
  const corr1 = correspond(bigNewOutline, bigNewOutline);
  const corr2 = correspond(bigNewOutline, bigNewOutline);
  assert.equal(corr1, corr2, "correspond is memoised per outline pair");

  const t0 = performance.now();
  const fullLabel = hunkLabel(null, bigNewOutline, addedRows);
  for (let h = 0; h < 10; h++) {
    const start = h * 2_000 + 1;
    hunkLabel(bigNewOutline, bigNewOutline, [addRow(start + 1), addRow(start + 2)]);
  }
  const elapsedMs = performance.now() - t0;

  assert.equal(fullLabel.length, 1);
  assert.equal(fullLabel[0]?.[0]?.name, "huge suite");
  assert.ok(
    elapsedMs < 250,
    `expected < 250 ms for 20k-line hunkLabel, took ${elapsedMs.toFixed(2)} ms`,
  );

  // 5,000 changed symbols in one hunk (linear prefix filter) runs under budget
  const manyChangedRows: DiffLine[] = Array.from({ length: 4_999 }, (_, i) => addRow(2 + i * 4));
  const tPrefix0 = performance.now();
  const manyPaths = hunkLabel(bigNewOutline, bigNewOutline, manyChangedRows);
  const prefixElapsedMs = performance.now() - tPrefix0;
  assert.equal(manyPaths.length, 4_999);
  assert.ok(
    prefixElapsedMs < 250,
    `expected < 250 ms for 5,000 changed symbols prefix filter, took ${prefixElapsedMs.toFixed(2)} ms`,
  );
});

void test("changedSymbols and unchangedSymbols: statuses, nested indent paths, contiguous ranges, move promotion, and unchanged list (§2)", () => {
  const oldOutline = outline([
    sym("interface", "SchedulerOptions", 1, 5),
    sym("class", "ReviewScheduler", 7, 85, [
      sym("method", "constructor", 8, 12),
      sym("method", "enqueue", 14, 18),
      sym("method", "pending", 20, 24),
      sym("method", "pump", 26, 35),
      sym("method", "run", 37, 57),
      sym("method", "backoff", 59, 64),
      sym("method", "prune", 66, 70),
      sym("method", "drain", 72, 75),
    ]),
  ]);

  const newOutline = outline([
    sym("interface", "SchedulerOptions", 1, 7),
    sym("class", "ReviewScheduler", 9, 95, [
      sym("method", "constructor", 10, 14),
      sym("method", "enqueue", 16, 20),
      sym("method", "pending", 22, 26),
      sym("method", "pump", 28, 41),
      sym("method", "nextRunnable", 43, 47),
      sym("method", "run", 49, 69),
      sym("method", "prune", 71, 75),
      sym("method", "drain", 77, 80),
    ]),
    sym("function", "isRetryable", 97, 99),
  ]);

  const rows: DiffLine[] = [
    // SchedulerOptions: +2 lines (lines 5, 6 on RIGHT)
    addRow(5),
    addRow(6),
    // Extra line inside ReviewScheduler outside methods (line 15 on RIGHT)
    addRow(15),
    // pump: -3 lines (28..30 on LEFT), +7 lines (30..34 and 38..39 on RIGHT)
    delRow(28),
    delRow(29),
    delRow(30),
    addRow(30),
    addRow(31),
    addRow(32),
    addRow(33),
    addRow(34),
    addRow(38),
    addRow(39),
    // nextRunnable (added): +5 lines (43..47 on RIGHT)
    addRow(43),
    addRow(44),
    addRow(45),
    addRow(46),
    addRow(47),
    // run: -2 lines (50, 54 on LEFT), +2 lines (63, 67 on RIGHT)
    delRow(50),
    delRow(54),
    addRow(63),
    addRow(67),
    // backoff (removed): -6 lines (59..64 on LEFT)
    delRow(59),
    delRow(60),
    delRow(61),
    delRow(62),
    delRow(63),
    delRow(64),
    // isRetryable (added): +3 lines (97..99 on RIGHT)
    addRow(97),
    addRow(98),
    addRow(99),
  ];

  // 1. Without move index: backoff is "removed"
  const withoutMoves = changedSymbols(oldOutline, newOutline, rows);
  assert.deepEqual(
    withoutMoves.map((c) => ({
      names: c.path.map((s) => `${s.side}:${s.name}`),
      status: c.status,
      additions: c.additions,
      deletions: c.deletions,
      changedOld: c.changedOld,
      changedNew: c.changedNew,
    })),
    [
      {
        names: ["RIGHT:SchedulerOptions"],
        status: "modified",
        additions: 2,
        deletions: 0,
        changedOld: [],
        changedNew: [[5, 6]],
      },
      {
        names: ["RIGHT:ReviewScheduler"],
        status: "modified",
        additions: 15,
        deletions: 11,
        changedOld: [
          [28, 30],
          [50, 50],
          [54, 54],
          [59, 64],
        ],
        changedNew: [
          [15, 15],
          [30, 34],
          [38, 39],
          [43, 47],
          [63, 63],
          [67, 67],
        ],
      },
      {
        names: ["RIGHT:ReviewScheduler", "RIGHT:pump"],
        status: "modified",
        additions: 7,
        deletions: 3,
        changedOld: [[28, 30]],
        changedNew: [
          [30, 34],
          [38, 39],
        ],
      },
      {
        names: ["RIGHT:ReviewScheduler", "RIGHT:nextRunnable"],
        status: "added",
        additions: 5,
        deletions: 0,
        changedOld: [],
        changedNew: [[43, 47]],
      },
      {
        names: ["RIGHT:ReviewScheduler", "RIGHT:run"],
        status: "modified",
        additions: 2,
        deletions: 2,
        changedOld: [
          [50, 50],
          [54, 54],
        ],
        changedNew: [
          [63, 63],
          [67, 67],
        ],
      },
      {
        names: ["RIGHT:ReviewScheduler", "LEFT:backoff"],
        status: "removed",
        additions: 0,
        deletions: 6,
        changedOld: [[59, 64]],
        changedNew: [],
      },
      {
        names: ["RIGHT:isRetryable"],
        status: "added",
        additions: 3,
        deletions: 0,
        changedOld: [],
        changedNew: [[97, 99]],
      },
    ],
  );

  // 2. With one CodeMove covering backoff (59..64): backoff becomes "movedAway"
  const singleMove: CodeMove = {
    id: "m1",
    source: { path: "src/review/scheduler.ts", startLine: 59, endLine: 64 },
    target: { path: "src/review/retry.ts", startLine: 2, endLine: 7 },
    kind: "edited",
  };
  const withMoves = changedSymbols(oldOutline, newOutline, rows, {
    moves: [singleMove],
    oldPath: "src/review/scheduler.ts",
    newPath: "src/review/scheduler.ts",
  });
  const backoffEntry = withMoves.find((c) => c.path.at(-1)?.name === "backoff");
  assert.deepEqual(backoffEntry, {
    path: [
      { kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 9 },
      { kind: "method", name: "backoff", side: "LEFT", startLine: 59 },
    ],
    status: "movedAway",
    movedTo: { path: "src/review/retry.ts", line: 2 },
    additions: 0,
    deletions: 6,
    changedOld: [[59, 64]],
    changedNew: [],
  });

  // 3. Unchanged symbols in pre-order traversal
  const unchanged = unchangedSymbols(oldOutline, newOutline, withMoves);
  assert.deepEqual(
    unchanged.map((p) => p.map((s) => s.name).join(" › ")),
    [
      "ReviewScheduler › constructor",
      "ReviewScheduler › enqueue",
      "ReviewScheduler › pending",
      "ReviewScheduler › prune",
      "ReviewScheduler › drain",
    ],
  );

  // 4. firstChangedLine and changedLeafCount (excludes container ReviewScheduler)
  assert.equal(changedLeafCount(withMoves), 6);
  assert.deepEqual(firstChangedLine(backoffEntry, oldOutline, newOutline), {
    side: "LEFT",
    line: 59,
  });
  const pumpEntry = withMoves.find((c) => c.path.at(-1)?.name === "pump")!;
  assert.deepEqual(firstChangedLine(pumpEntry, oldOutline, newOutline), {
    side: "RIGHT",
    line: 30,
  });
});

void test("changedSymbols: movedHere when one CodeMove covers every added line of a symbol, and split-move rejection when multiple CodeMoves each cover only part (§2, §8)", () => {
  const retryNewOutline = outline([sym("function", "backoffDelay", 2, 7)]);
  const retryRows: DiffLine[] = [addRow(2), addRow(3), addRow(4), addRow(5), addRow(6), addRow(7)];

  // Split move: line detector produced two partial moves (2..4 and 6..7, line 5 edited in between)
  const splitMoves: CodeMove[] = [
    {
      id: "m-part1",
      source: { path: "src/review/scheduler.ts", startLine: 59, endLine: 61 },
      target: { path: "src/review/retry.ts", startLine: 2, endLine: 4 },
      kind: "exact",
    },
    {
      id: "m-part2",
      source: { path: "src/review/scheduler.ts", startLine: 63, endLine: 64 },
      target: { path: "src/review/retry.ts", startLine: 6, endLine: 7 },
      kind: "exact",
    },
  ];

  const withSplitMoves = changedSymbols(null, retryNewOutline, retryRows, {
    moves: splitMoves,
    oldPath: null,
    newPath: "src/review/retry.ts",
  });
  assert.equal(withSplitMoves[0]?.status, "added", "split move does not cover all lines 2..7");
  assert.equal(withSplitMoves[0]?.movedFrom, undefined);

  // Whole-symbol move: one CodeMove covers 2..7
  const wholeMove: CodeMove = {
    id: "m-whole",
    source: { path: "src/review/scheduler.ts", startLine: 59, endLine: 64 },
    target: { path: "src/review/retry.ts", startLine: 2, endLine: 7 },
    kind: "edited",
  };
  const withWholeMove = changedSymbols(null, retryNewOutline, retryRows, {
    moves: [wholeMove],
    oldPath: null,
    newPath: "src/review/retry.ts",
  });
  assert.deepEqual(withWholeMove, [
    {
      path: [{ kind: "function", name: "backoffDelay", side: "RIGHT", startLine: 2 }],
      status: "movedHere",
      movedFrom: { path: "src/review/scheduler.ts", line: 59 },
      additions: 6,
      deletions: 0,
      changedOld: [],
      changedNew: [[2, 7]],
    },
  ]);

  // Matched container whose ONLY changed lines are a movedAway child stays "modified"
  const containerOld = outline([
    sym("class", "ReviewScheduler", 1, 70, [sym("method", "backoff", 59, 64)]),
  ]);
  const containerNew = outline([sym("class", "ReviewScheduler", 1, 60, [])]);
  const delOnlyRows = [delRow(59), delRow(60), delRow(61), delRow(62), delRow(63), delRow(64)];
  const containerChanged = changedSymbols(containerOld, containerNew, delOnlyRows, {
    moves: [wholeMove],
    oldPath: "src/review/scheduler.ts",
    newPath: "src/review/scheduler.ts",
  });
  assert.equal(
    containerChanged[0]?.status,
    "modified",
    "matched container stays modified even when its only changed lines are in a movedAway child",
  );
  assert.equal(containerChanged[1]?.status, "movedAway");

  // Split move on source (movedAway): neither partial move covers 59..64 (guards lastOld <= endLine)
  const containerWithSplitMoves = changedSymbols(containerOld, containerNew, delOnlyRows, {
    moves: splitMoves,
    oldPath: "src/review/scheduler.ts",
    newPath: "src/review/scheduler.ts",
  });
  assert.equal(
    containerWithSplitMoves[1]?.status,
    "removed",
    "split move on source does not promote to movedAway",
  );
  assert.equal(containerWithSplitMoves[1]?.movedTo, undefined);

  // Path filters: a move on another file with matching line numbers must be ignored
  const otherFileMove: CodeMove = {
    id: "m-other",
    source: { path: "src/other.ts", startLine: 1, endLine: 200 },
    target: { path: "src/other-dest.ts", startLine: 1, endLine: 200 },
    kind: "exact",
  };
  const withOtherSource = changedSymbols(containerOld, containerNew, delOnlyRows, {
    moves: [otherFileMove],
    oldPath: "src/review/scheduler.ts",
    newPath: "src/review/scheduler.ts",
  });
  assert.equal(
    withOtherSource[1]?.status,
    "removed",
    "move from a different oldPath does not promote to movedAway",
  );
  const withOtherTarget = changedSymbols(null, retryNewOutline, retryRows, {
    moves: [otherFileMove],
    oldPath: null,
    newPath: "src/review/retry.ts",
  });
  assert.equal(
    withOtherTarget[0]?.status,
    "added",
    "move to a different newPath does not promote to movedHere",
  );
});

void test("firstChangedLine: compares relative offsets from old and new symbol startLine when deletion precedes addition (B1)", () => {
  const oldOut = outline([sym("function", "run", 1, 20), sym("function", "shifted", 10, 30)]);
  const newOut = outline([sym("function", "run", 1, 20), sym("function", "shifted", 20, 40)]);

  // run (old 1..20 / new 1..20) loses a guard at old 3 and gains a line at new 15 -> LEFT:3
  const rows: DiffLine[] = [delRow(3), addRow(15), delRow(12), addRow(35)];
  const changed = changedSymbols(oldOut, newOut, rows);
  const runEntry = changed.find((c) => c.path.at(-1)?.name === "run")!;
  assert.deepEqual(firstChangedLine(runEntry, oldOut, newOut), { side: "LEFT", line: 3 });

  // shifted (old 10..30 / new 20..40) has deletion at old 12 (offset +2) and addition at new 35 (offset +15) -> LEFT:12
  const shiftedEntry = changed.find((c) => c.path.at(-1)?.name === "shifted")!;
  assert.deepEqual(firstChangedLine(shiftedEntry, oldOut, newOut), { side: "LEFT", line: 12 });

  // When addition offset (+2) is earlier than or equal to deletion offset (+5) -> RIGHT
  const addFirstRows: DiffLine[] = [addRow(22), delRow(15)];
  const addFirstChanged = changedSymbols(oldOut, newOut, addFirstRows);
  const shiftedAddFirst = addFirstChanged.find((c) => c.path.at(-1)?.name === "shifted")!;
  assert.deepEqual(firstChangedLine(shiftedAddFirst, oldOut, newOut), { side: "RIGHT", line: 22 });
});

void test("changedSymbols: nested moved symbol computes movedTo.line and movedFrom.line from symbol offset within the move block, clamped to endLine (B2)", () => {
  // Class C (a.ts 10..60) moved whole to b.ts 100..150; method late (a.ts 50..58 -> b.ts 140..148)
  const oldA = outline([
    sym("class", "C", 10, 60, [sym("method", "early", 12, 20), sym("method", "late", 50, 58)]),
  ]);
  const newB = outline([
    sym("class", "C", 100, 150, [
      sym("method", "early", 102, 110),
      sym("method", "late", 140, 148),
    ]),
  ]);

  const delRowsA: DiffLine[] = [];
  for (let line = 10; line <= 60; line++) delRowsA.push(delRow(line));
  const addRowsB: DiffLine[] = [];
  for (let line = 100; line <= 150; line++) addRowsB.push(addRow(line));

  const classMove: CodeMove = {
    id: "m-class",
    source: { path: "a.ts", startLine: 10, endLine: 60 },
    target: { path: "b.ts", startLine: 100, endLine: 150 },
    kind: "exact",
  };

  const changedA = changedSymbols(oldA, null, delRowsA, {
    moves: [classMove],
    oldPath: "a.ts",
    newPath: null,
  });
  assert.deepEqual(
    changedA.map((c) => ({ name: c.path.at(-1)?.name, status: c.status, movedTo: c.movedTo })),
    [
      { name: "C", status: "movedAway", movedTo: { path: "b.ts", line: 100 } },
      { name: "early", status: "movedAway", movedTo: { path: "b.ts", line: 102 } },
      { name: "late", status: "movedAway", movedTo: { path: "b.ts", line: 140 } },
    ],
  );

  const changedB = changedSymbols(null, newB, addRowsB, {
    moves: [classMove],
    oldPath: null,
    newPath: "b.ts",
  });
  assert.deepEqual(
    changedB.map((c) => ({ name: c.path.at(-1)?.name, status: c.status, movedFrom: c.movedFrom })),
    [
      { name: "C", status: "movedHere", movedFrom: { path: "a.ts", line: 10 } },
      { name: "early", status: "movedHere", movedFrom: { path: "a.ts", line: 12 } },
      { name: "late", status: "movedHere", movedFrom: { path: "a.ts", line: 50 } },
    ],
  );

  // Clamping when target/source block is shorter than the offset
  const shrunkMove: CodeMove = {
    id: "m-shrunk",
    source: { path: "a.ts", startLine: 10, endLine: 60 },
    target: { path: "b.ts", startLine: 100, endLine: 120 },
    kind: "edited",
  };
  const clampedA = changedSymbols(oldA, null, delRowsA, {
    moves: [shrunkMove],
    oldPath: "a.ts",
    newPath: null,
  });
  assert.deepEqual(clampedA.find((c) => c.path.at(-1)?.name === "late")?.movedTo, {
    path: "b.ts",
    line: 120,
  });
});

void test("changedSymbols: degrades to [] when one side's outline is null on a file that exists on both sides (S3)", () => {
  const out = outline([sym("function", "fn", 1, 10)]);
  // Both sides have rows in the diff
  assert.deepEqual(changedSymbols(null, out, [delRow(1), addRow(1)]), []);
  assert.deepEqual(changedSymbols(out, null, [delRow(1), addRow(1)]), []);
  assert.deepEqual(changedSymbols(null, out, [ctxRow(1, 1), addRow(2)]), []);
  // Both oldPath and newPath exist (e.g. modified file with only additions)
  assert.deepEqual(
    changedSymbols(null, out, [addRow(2)], { oldPath: "src/a.ts", newPath: "src/a.ts" }),
    [],
  );
  assert.deepEqual(
    changedSymbols(out, null, [delRow(2)], { oldPath: "src/a.ts", newPath: "src/a.ts" }),
    [],
  );
});

void test("changedSymbols: column-bounded CodeMove does not count as covering partial boundary lines (S4)", () => {
  const oldOut = outline([sym("function", "fn", 10, 20)]);
  const newOut = outline([sym("function", "fn", 10, 20)]);
  const delRows: DiffLine[] = [];
  const addRows: DiffLine[] = [];
  for (let l = 10; l <= 20; l++) {
    delRows.push(delRow(l));
    addRows.push(addRow(l));
  }

  // startColumn on startLine 10 means line 10 is only partially moved (effectiveStart = 11)
  const partialStartMove: CodeMove = {
    id: "m-col-start",
    source: { path: "a.ts", startLine: 10, endLine: 20, startColumn: 5 },
    target: { path: "b.ts", startLine: 10, endLine: 20, startColumn: 5 },
    kind: "exact",
  };
  assert.equal(
    changedSymbols(oldOut, null, delRows, { moves: [partialStartMove], oldPath: "a.ts" })[0]
      ?.status,
    "removed",
  );
  assert.equal(
    changedSymbols(null, newOut, addRows, { moves: [partialStartMove], newPath: "b.ts" })[0]
      ?.status,
    "added",
  );

  // endColumn on endLine 20 means line 20 is only partially moved (effectiveEnd = 19)
  const partialEndMove: CodeMove = {
    id: "m-col-end",
    source: { path: "a.ts", startLine: 10, endLine: 20, endColumn: 12 },
    target: { path: "b.ts", startLine: 10, endLine: 20, endColumn: 12 },
    kind: "exact",
  };
  assert.equal(
    changedSymbols(oldOut, null, delRows, { moves: [partialEndMove], oldPath: "a.ts" })[0]?.status,
    "removed",
  );
  assert.equal(
    changedSymbols(null, newOut, addRows, { moves: [partialEndMove], newPath: "b.ts" })[0]?.status,
    "added",
  );

  // If the column-bounded move starts at line 9 (with startColumn) and ends at line 21 (with endColumn),
  // effective whole lines are 10..20, which DOES cover 10..20!
  const widerColMove: CodeMove = {
    id: "m-col-wider",
    source: { path: "a.ts", startLine: 9, endLine: 21, startColumn: 5, endColumn: 12 },
    target: { path: "b.ts", startLine: 9, endLine: 21, startColumn: 5, endColumn: 12 },
    kind: "exact",
  };
  assert.equal(
    changedSymbols(oldOut, null, delRows, { moves: [widerColMove], oldPath: "a.ts" })[0]?.status,
    "movedAway",
  );
  assert.equal(
    changedSymbols(null, newOut, addRows, { moves: [widerColMove], newPath: "b.ts" })[0]?.status,
    "movedHere",
  );
});

void test("findOutlineSymbol and symbolSegmentId", () => {
  const inner = sym("method", "run", 38, 68);
  const cls = sym("class", "ReviewScheduler", 1, 75, [inner]);
  const out = outline([cls]);

  assert.equal(symbolSegmentId({ kind: "method", name: "run", startLine: 38 }), "38:method:run");
  assert.equal(findOutlineSymbol(out, "38:method:run"), inner);
  assert.equal(
    findOutlineSymbol(out, { kind: "method", name: "ReviewScheduler.run", startLine: 38 }),
    inner,
  );
  assert.equal(
    findOutlineSymbol(out, { kind: "class", name: "ReviewScheduler", startLine: 1 }),
    cls,
  );
  assert.equal(findOutlineSymbol(out, "99:method:missing"), null);
  assert.equal(findOutlineSymbol(null, "38:method:missing"), null);
});

void test("identifierAt handles private #identifiers, @ivar/@@cvar, $identifiers, and Ruby ?/! suffixes (§3.9)", () => {
  const privLine =
    "  return this.#secret + this.clock.now(Status.Active, Ns.Status.Idle, DEFAULTS);";
  // `#secret` starts at index 14 ('#') and ends at 21
  assert.deepEqual(identifierAt(privLine, 14), { name: "#secret", start: 14, end: 21 });
  assert.deepEqual(identifierAt(privLine, 15), { name: "#secret", start: 14, end: 21 });
  assert.deepEqual(identifierAt(privLine, 29), { name: "clock", start: 29, end: 34 });
  assert.deepEqual(identifierAt(privLine, 35), { name: "now", start: 35, end: 38 });
  assert.deepEqual(identifierAt(privLine, 46), { name: "Active", start: 46, end: 52 });
  assert.deepEqual(identifierAt(privLine, 64), { name: "Idle", start: 64, end: 68 });
  assert.deepEqual(identifierAt(privLine, 70), { name: "DEFAULTS", start: 70, end: 78 });

  // `#7` in `octo/purr#7` is rejected as numeric
  assert.equal(identifierAt("octo/purr#7", 9), null);
  assert.equal(identifierAt("octo/purr#7", 10), null);

  // `@ivar`, `@@cvar`, `$global`, and Ruby `valid?` / `save!` suffixes (§3.9)
  const rubyLine =
    "  return [@host, @@instances, $stdout, user.valid?, record.save!(1), obj?.prop]";
  assert.deepEqual(identifierAt(rubyLine, rubyLine.indexOf("@host")), {
    name: "@host",
    start: rubyLine.indexOf("@host"),
    end: rubyLine.indexOf("@host") + 5,
  });
  assert.deepEqual(identifierAt(rubyLine, rubyLine.indexOf("@@instances") + 1), {
    name: "@@instances",
    start: rubyLine.indexOf("@@instances"),
    end: rubyLine.indexOf("@@instances") + 11,
  });
  assert.deepEqual(identifierAt(rubyLine, rubyLine.indexOf("$stdout")), {
    name: "$stdout",
    start: rubyLine.indexOf("$stdout"),
    end: rubyLine.indexOf("$stdout") + 7,
  });
  assert.deepEqual(identifierAt(rubyLine, rubyLine.indexOf("valid?") + 5), {
    name: "valid?",
    start: rubyLine.indexOf("valid?"),
    end: rubyLine.indexOf("valid?") + 6,
  });
  assert.deepEqual(identifierAt(rubyLine, rubyLine.indexOf("save!") + 4), {
    name: "save!",
    start: rubyLine.indexOf("save!"),
    end: rubyLine.indexOf("save!") + 5,
  });
  // Optional chaining `obj?.prop` does NOT attach `?` to `obj`
  assert.deepEqual(identifierAt(rubyLine, rubyLine.indexOf("obj?.prop")), {
    name: "obj",
    start: rubyLine.indexOf("obj?.prop"),
    end: rubyLine.indexOf("obj?.prop") + 3,
  });
});

void test("extractChangeBlocks and isFormattingOnlyHunk handle del+add, pure-del, pure-add, and multi-block hunks (§6)", () => {
  const blocks = extractChangeBlocks([
    {
      oldStart: 10,
      newStart: 10,
      lines: [
        ctxRow(10, 10),
        delRow(11),
        delRow(12),
        addRow(11),
        ctxRow(13, 12),
        delRow(14),
        ctxRow(15, 13),
        addRow(14),
      ],
    },
  ]);

  assert.deepEqual(blocks, [
    { oldStart: 11, oldEnd: 12, newStart: 11, newEnd: 11 },
    { oldStart: 14, oldEnd: 14, newStart: 13, newEnd: 12 },
    { oldStart: 16, oldEnd: 15, newStart: 14, newEnd: 14 },
  ]);

  const rows = [ctxRow(78, 85), delRow(79), delRow(80), delRow(81), delRow(82), addRow(86)];
  assert.equal(
    isFormattingOnlyHunk(rows, [{ oldStart: 79, oldEnd: 82, newStart: 86, newEnd: 86 }]),
    true,
  );
  assert.equal(
    isFormattingOnlyHunk(rows, [{ oldStart: 79, oldEnd: 81, newStart: 86, newEnd: 86 }]),
    false,
  );
  assert.equal(
    isFormattingOnlyHunk(rows, [{ oldStart: 79, oldEnd: 82, newStart: 87, newEnd: 87 }]),
    false,
  );
  assert.equal(
    isFormattingOnlyHunk([ctxRow(10, 10)], [{ oldStart: 1, oldEnd: 20, newStart: 1, newEnd: 20 }]),
    false,
  );

  // changedSymbols sets status: "formattingOnly" when all changedOld and changedNew ranges of a modified symbol are covered by formattingOnlyRuns
  const oldOut = outline([
    sym("class", "ReviewScheduler", 1, 20, [
      sym("method", "reflowed", 2, 6),
      sym("method", "edited", 10, 15),
    ]),
  ]);
  const newOut = outline([
    sym("class", "ReviewScheduler", 1, 18, [
      sym("method", "reflowed", 2, 4),
      sym("method", "edited", 8, 13),
    ]),
  ]);
  const fmtChanged = changedSymbols(
    oldOut,
    newOut,
    [delRow(3), delRow(4), delRow(5), addRow(3), delRow(12), addRow(10)],
    {
      formattingOnlyRuns: [{ oldStart: 3, oldEnd: 5, newStart: 3, newEnd: 3 }],
    },
  );
  assert.deepEqual(
    fmtChanged.map((c) => ({ name: c.path[c.path.length - 1]!.name, status: c.status })),
    [
      { name: "ReviewScheduler", status: "modified" },
      { name: "reflowed", status: "formattingOnly" },
      { name: "edited", status: "modified" },
    ],
  );
});
