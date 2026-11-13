import { test } from "node:test";
import assert from "node:assert/strict";
import type { BlobOutline, DiffLine, OutlineSymbol } from "@purr/api-types";
import { correspond, hunkLabel, hunkLabelSegments } from "@purr/symbols";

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
