import { describe, expect, it } from "vitest";
import type { BlobOutline, DiffFile, DiffHunk, DiffLine, OutlineSymbol } from "@purr/api-types";
import { correspond, formatHunkSymbolName, hunkLabel, hunkLabelSegments } from "@purr/symbols";

import {
  applySymbolExpansion,
  computeContainerFolds,
  countMissingSymbolLines,
  formatExpandedSymbolName,
  formatSymbolHoverAction,
  getSymbolCoverageIndex,
  hunkExpandedSymbols,
  isContainerSymbolKind,
  nextSymbolViewState,
  pickFocusedHunkSymbolId,
  presentRightLineSet,
  resolveEffectiveExpandedSymbols,
  symbolContextRequests,
} from "./symbolExpand.ts";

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

const makeOutline = (
  symbols: OutlineSymbol[],
  blob = "new-blob",
  language = "typescript",
): BlobOutline => ({
  blob,
  language,
  symbols,
});

const ctx = (oldNumber: number, newNumber: number, text = `L${newNumber}`): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text,
});

const add = (newNumber: number, text = `+L${newNumber}`): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber,
  text,
});

const del = (oldNumber: number, text = `-L${oldNumber}`): DiffLine => ({
  type: "del",
  oldNumber,
  newNumber: null,
  text,
});

describe("symbolExpand pure helpers (§3)", () => {
  it("formats symbol names, hovercard actions (F4), and container kinds (F7)", () => {
    expect(isContainerSymbolKind("class")).toBe(true);
    expect(isContainerSymbolKind("namespace")).toBe(true);
    expect(isContainerSymbolKind("interface")).toBe(true);
    expect(isContainerSymbolKind("enum")).toBe(true);
    expect(isContainerSymbolKind("test")).toBe(true);
    expect(isContainerSymbolKind("function")).toBe(false);
    expect(isContainerSymbolKind("method")).toBe(false);

    expect(formatHunkSymbolName({ kind: "method", name: "run" })).toBe("run");
    expect(formatHunkSymbolName({ kind: "test", name: "retries" })).toBe('"retries"');

    expect(formatExpandedSymbolName({ kind: "method", name: "run" })).toBe("run()");
    expect(formatExpandedSymbolName({ kind: "function", name: "run()" })).toBe("run()");
    expect(formatExpandedSymbolName({ kind: "class", name: "ReviewScheduler" })).toBe(
      "ReviewScheduler",
    );
    expect(formatExpandedSymbolName({ kind: "test", name: "retries failed jobs" })).toBe(
      '"retries failed jobs"',
    );

    const runSym = sym("method", "run", 10, 20);
    expect(formatSymbolHoverAction(runSym, false, 4)).toBe("Show all of run() · 4 more lines");
    expect(formatSymbolHoverAction(runSym, false, 1)).toBe("Show all of run() · 1 more line");
    expect(formatSymbolHoverAction(runSym, false, 0)).toBe("Show all of run()");
    expect(formatSymbolHoverAction(runSym, true, 4)).toBe("Collapse run()");
  });

  it("counts missing symbol lines and builds bounded per-symbol BlobLinesRequests", () => {
    const runSym = sym("method", "run", 53, 70);
    const present = new Set<number>([60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70]);
    expect(countMissingSymbolLines(runSym, present)).toBe(7);

    const hunk: DiffHunk = {
      header: "",
      oldStart: 60,
      newStart: 60,
      lines: Array.from({ length: 11 }, (_, i) => ctx(60 + i, 60 + i)),
    };
    expect(getSymbolCoverageIndex({ hunks: [hunk] }).countMissingLines(runSym)).toBe(7);

    const reqs = symbolContextRequests([runSym], present, "head-sha", "src/scheduler.ts");
    expect(reqs).toEqual([{ rev: "head-sha", path: "src/scheduler.ts", from: 53, to: 70 }]);

    // When all lines are already present, no request is needed
    const allPresent = new Set<number>(Array.from({ length: 18 }, (_, i) => 53 + i));
    expect(countMissingSymbolLines(runSym, allPresent)).toBe(0);
    expect(symbolContextRequests([runSym], allPresent, "head-sha", "src/scheduler.ts")).toEqual([]);

    // Huge symbol (> maxSpan) slices into bounded requests
    const hugeSym = sym("class", "Huge", 1, 2500);
    const sliced = symbolContextRequests([hugeSym], new Set(), "head-sha", "src/huge.ts", 1000);
    expect(sliced).toEqual([
      { rev: "head-sha", path: "src/huge.ts", from: 1, to: 1000 },
      { rev: "head-sha", path: "src/huge.ts", from: 1001, to: 2000 },
      { rev: "head-sha", path: "src/huge.ts", from: 2001, to: 2500 },
    ]);

    // Per-symbol requests are not merged across symbols (B3: keeps cached child request intact)
    const clsSym = sym("class", "ReviewScheduler", 1, 100);
    const perSymbolReqs = symbolContextRequests(
      [runSym, clsSym],
      present,
      "head-sha",
      "src/scheduler.ts",
    );
    expect(perSymbolReqs).toEqual([
      { rev: "head-sha", path: "src/scheduler.ts", from: 53, to: 70 },
      { rev: "head-sha", path: "src/scheduler.ts", from: 1, to: 100 },
    ]);
  });

  it("splices symbol context lines, joins touching hunks, and re-derives joined hunk labels", () => {
    const hunk1: DiffHunk = {
      header: "export class ReviewScheduler {",
      oldStart: 27,
      newStart: 31,
      lines: [ctx(27, 31), del(28), add(32), ctx(29, 33)],
    };
    const hunk2: DiffHunk = {
      header: "export class ReviewScheduler {",
      oldStart: 35,
      newStart: 39,
      lines: [ctx(35, 39), del(36), add(40), ctx(37, 41)],
    };
    const file: DiffFile = {
      oldPath: "src/scheduler.ts",
      path: "src/scheduler.ts",
      displayPath: "src/scheduler.ts",
      oldBlob: "old-b",
      newBlob: "new-b",
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 2,
      hunks: [hunk1, hunk2],
    };

    const runSym = sym("method", "run", 34, 41);
    const oldOutline = makeOutline(
      [
        sym("class", "ReviewScheduler", 1, 50, [
          sym("method", "nextRunnable", 27, 30),
          sym("method", "run", 31, 38),
        ]),
      ],
      "old-b",
    );
    const newOutline = makeOutline(
      [sym("class", "ReviewScheduler", 1, 55, [sym("method", "nextRunnable", 31, 33), runSym])],
      "new-b",
    );
    const corr = correspond(oldOutline, newOutline);

    const filled = [
      {
        from: 34,
        lines: ["L34", "L35", "L36", "L37", "L38", "L39", "L40", "L41"],
      },
    ];

    const result = applySymbolExpansion(file, filled, [runSym], new Set(), corr);

    expect(result.file.hunks).toHaveLength(1);
    const joined = result.file.hunks[0]!;
    expect(joined.oldStart).toBe(27);
    expect(joined.newStart).toBe(31);
    expect(joined.expanded).toBeUndefined();
    expect(result.splicedSymbols).toEqual([runSym]);
    expect(hunkExpandedSymbols(joined, result.splicedSymbols)).toEqual([runSym]);

    const segments = hunkLabelSegments(hunkLabel(oldOutline, newOutline, joined.lines));
    expect(segments.ancestors.map((a) => a.name)).toEqual(["ReviewScheduler"]);
    expect(segments.leaves.map((l) => l.name)).toEqual(["nextRunnable", "run"]);
  });

  it("folds unchanged member symbols when expanding a container, never hides changed or pinned lines (B1), and respects presence & deletion-only rules", () => {
    const constructorSym = sym("method", "constructor", 20, 23, [], 20);
    // Multi-line signature: startLine 24, headerEndLine 25, endLine 28 (3 body lines 26..28)
    const enqueueSym = sym("method", "enqueue", 24, 28, [], 25);
    const pendingSym = sym("method", "pending", 29, 31, [], 29);
    const pumpSym = sym("method", "pump", 33, 36, [], 33);
    const schedulerClass = sym(
      "class",
      "ReviewScheduler",
      18,
      37,
      [constructorSym, enqueueSym, pendingSym, pumpSym],
      18,
    );

    const newOutline = makeOutline([schedulerClass], "new-b");
    const oldOutline = makeOutline([schedulerClass], "old-b");
    const corr = correspond(oldOutline, newOutline);

    const initialHunk: DiffHunk = {
      header: "export class ReviewScheduler {",
      oldStart: 32,
      newStart: 32,
      lines: [ctx(32, 32), ctx(33, 33), del(34), add(34), ctx(35, 35), ctx(36, 36), ctx(37, 37)],
    };
    const file: DiffFile = {
      oldPath: "src/scheduler.ts",
      path: "src/scheduler.ts",
      displayPath: "src/scheduler.ts",
      oldBlob: "old-b",
      newBlob: "new-b",
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [initialHunk],
    };

    const filled = [
      {
        from: 18,
        lines: Array.from({ length: 37 - 18 + 1 }, (_, i) => `line ${18 + i}`),
      },
    ];

    const folded = applySymbolExpansion(file, filled, [schedulerClass], new Set(), corr);

    expect(folded.file.hunks).toHaveLength(1);
    const shownRightLines = [...presentRightLineSet(folded.file.hunks)].toSorted((a, b) => a - b);

    expect(shownRightLines).toEqual([18, 19, 20, 24, 25, 29, 32, 33, 34, 35, 36, 37]);
    expect(folded.foldsByRightLine.get(20)?.hiddenCount).toBe(3);
    expect(folded.foldsByRightLine.get(25)?.hiddenCount).toBe(3);
    expect(folded.foldsByRightLine.get(29)?.hiddenCount).toBe(2);
    expect(folded.foldsByRightLine.has(33)).toBe(false);

    // B1: Pinning RIGHT:22 (thread/note/composer/annotation inside constructor) prevents constructor from folding
    const withPinnedRight = applySymbolExpansion(
      file,
      filled,
      [schedulerClass],
      new Set(),
      corr,
      new Set(["RIGHT:22"]),
    );
    expect(withPinnedRight.foldsByRightLine.has(20)).toBe(false);
    expect(presentRightLineSet(withPinnedRight.file.hunks).has(22)).toBe(true);

    // B1: Pinning LEFT:27 (inside enqueue 24..28) also prevents enqueue from folding
    const withPinnedLeft = applySymbolExpansion(
      file,
      filled,
      [schedulerClass],
      new Set(),
      corr,
      new Set(["LEFT:27"]),
    );
    expect(withPinnedLeft.foldsByRightLine.has(25)).toBe(false);
    expect(presentRightLineSet(withPinnedLeft.file.hunks).has(27)).toBe(true);

    // Mutation gap: deletion-only member never folds
    const delOnlyHunk: DiffHunk = {
      header: "",
      oldStart: 18,
      newStart: 18,
      lines: [
        ctx(18, 18),
        ctx(19, 19),
        ctx(20, 20),
        del(21), // pure deletion inside constructor (20..23)
        ctx(22, 21),
        ctx(23, 22),
        ctx(24, 23),
        ...Array.from({ length: 14 }, (_, i) => ctx(25 + i, 24 + i)),
      ],
    };
    const delOnlyFolds = computeContainerFolds([delOnlyHunk], [schedulerClass], new Set(), corr);
    expect(delOnlyFolds.foldsByRightLine.has(20)).toBe(false);

    // Mutation gap: presence requirement (member whose lines are not all present in hunks does not fold)
    const partialHunk: DiffHunk = {
      header: "",
      oldStart: 20,
      newStart: 20,
      lines: [ctx(20, 20), ctx(21, 21)], // missing 22..23 of constructor
    };
    const partialFolds = computeContainerFolds([partialHunk], [schedulerClass], new Set(), corr);
    expect(partialFolds.foldsByRightLine.has(20)).toBe(false);
  });

  it("B2: resolveEffectiveExpandedSymbols drops expansions whose hunk disappeared (including when a later deletion has leading context inside the symbol) or whose RIGHT blob changed", () => {
    const runSym = sym("method", "run", 40, 50);
    const backoffOld = sym("method", "backoff", 51, 54);
    const snapshotSym = sym("method", "snapshot", 70, 90);
    const oldOutline = makeOutline([runSym, backoffOld, snapshotSym], "blob-old");
    const outlineV1 = makeOutline([runSym, snapshotSym], "blob-v1");
    const outlineV2 = makeOutline([runSym, snapshotSym], "blob-v2");
    const corr = correspond(oldOutline, outlineV1);

    // Exact probe: run (40..50) has no changes after whitespace toggle, but a deletion
    // at old lines 51..54 (backoff) has leading context at RIGHT:48..50!
    const deletionAfterRunHunks: DiffHunk[] = [
      {
        header: "",
        oldStart: 48,
        newStart: 48,
        lines: [
          ctx(48, 48),
          ctx(49, 49),
          ctx(50, 50),
          del(51),
          del(52),
          del(53),
          del(54),
          ctx(55, 51),
        ],
      },
      {
        header: "",
        oldStart: 70,
        newStart: 70,
        lines: [ctx(70, 70), add(75), ctx(76, 76)],
      },
    ];

    const effectiveAfterWsToggle = resolveEffectiveExpandedSymbols({
      symbolView: {
        blob: "blob-v1",
        expanded: [runSym.id, snapshotSym.id],
        unfolded: [],
      },
      newOutline: outlineV1,
      baseHunks: deletionAfterRunHunks,
      correspondence: corr,
    });
    expect(effectiveAfterWsToggle).toEqual([snapshotSym]);

    // When newOutline.blob changes (commit step or push), stored state for blob-v1 is dropped
    const effectiveAfterBlobChange = resolveEffectiveExpandedSymbols({
      symbolView: {
        blob: "blob-v1",
        expanded: [snapshotSym.id],
        unfolded: [],
      },
      newOutline: outlineV2,
      baseHunks: deletionAfterRunHunks,
      correspondence: corr,
    });
    expect(effectiveAfterBlobChange).toEqual([]);
  });

  it("B3 & nested toggle: per-symbol gate keeps child spliced while container loads, and clicking child while container is displayed shrinks directly to child on first click", () => {
    const runSym = sym("method", "run", 40, 50);
    const clsSym = sym("class", "ReviewScheduler", 18, 60, [runSym]);
    const outline = makeOutline([clsSym], "blob-1");

    const s1 = nextSymbolViewState({ expanded: [], unfolded: [] }, runSym.id, outline);
    expect(s1.expanded).toEqual([runSym.id]);

    // Expanding enclosing ReviewScheduler keeps runSym in expanded so its cached request stays active
    const s2 = nextSymbolViewState(s1, clsSym.id, outline);
    expect(s2.expanded).toEqual([runSym.id, clsSym.id]);

    // While only runSym's region (40..50) is filled (18..60 not loaded yet), runSym stays spliced!
    const file: DiffFile = {
      oldPath: "src/scheduler.ts",
      path: "src/scheduler.ts",
      displayPath: "src/scheduler.ts",
      oldBlob: "old-b",
      newBlob: "blob-1",
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 0,
      hunks: [{ header: "", oldStart: 45, newStart: 45, lines: [ctx(45, 45), add(46)] }],
    };
    const onlyRunFilled = [
      { from: 40, lines: Array.from({ length: 11 }, (_, i) => `line ${40 + i}`) },
    ];
    const partialExpansion = applySymbolExpansion(file, onlyRunFilled, [runSym, clsSym], new Set());
    expect(partialExpansion.splicedSymbols).toEqual([runSym]);
    expect(presentRightLineSet(partialExpansion.file.hunks).has(40)).toBe(true);

    // Once ReviewScheduler's full range (18..60) is also filled, ReviewScheduler subsumes runSym
    const bothFilled = [
      ...onlyRunFilled,
      { from: 18, lines: Array.from({ length: 43 }, (_, i) => `line ${18 + i}`) },
    ];
    const fullExpansion = applySymbolExpansion(file, bothFilled, [runSym, clsSym], new Set());
    expect(fullExpansion.splicedSymbols).toEqual([clsSym]);

    // Clicking `run` while `ReviewScheduler` is displayed shrinks directly to `run` on the FIRST click!
    const sShrink = nextSymbolViewState(s2, runSym.id, outline, new Set([clsSym.id]));
    expect(sShrink.expanded).toEqual([runSym.id]);

    // Also without explicit displayedSymbolIds (using activeExpandedSymbols over s2.expanded):
    const sShrinkImplicit = nextSymbolViewState(s2, runSym.id, outline);
    expect(sShrinkImplicit.expanded).toEqual([runSym.id]);

    // Clicking `run` again while `run` is displayed collapses `run` to `[]`!
    const sCollapseRun = nextSymbolViewState(sShrink, runSym.id, outline, new Set([runSym.id]));
    expect(sCollapseRun.expanded).toEqual([]);

    // Clicking ReviewScheduler while ReviewScheduler is displayed collapses both ReviewScheduler and runSym
    const s3 = nextSymbolViewState(s2, clsSym.id, outline, new Set([clsSym.id]));
    expect(s3.expanded).toEqual([]);
  });

  it("pickFocusedHunkSymbolId acts on the leaf under focus even when another leaf is expanded (F4)", () => {
    const pumpOld = sym("method", "pump", 28, 30);
    const nextRunNew = sym("method", "nextRunnable", 31, 36);
    const runNew = sym("method", "run", 38, 68);
    const oldOutline = makeOutline([sym("class", "ReviewScheduler", 1, 70, [pumpOld])]);
    const newOutline = makeOutline([sym("class", "ReviewScheduler", 1, 75, [nextRunNew, runNew])]);

    const hunk: DiffHunk = {
      header: "",
      oldStart: 28,
      newStart: 31,
      lines: [del(28), add(32), add(40)],
    };
    const labelPaths = hunkLabel(oldOutline, newOutline, hunk.lines);

    // Without focusLine, picks the first RIGHT leaf (nextRunnable, skipping LEFT-only pump)
    expect(
      pickFocusedHunkSymbolId({
        hunk,
        labelPaths,
        newOutline,
        expandedSymbols: [],
        focusLine: null,
      }),
    ).toBe(nextRunNew.id);

    // With focusLine inside run (RIGHT:40), picks run
    expect(
      pickFocusedHunkSymbolId({
        hunk,
        labelPaths,
        newOutline,
        expandedSymbols: [],
        focusLine: "RIGHT:40",
      }),
    ).toBe(runNew.id);

    // Even when nextRunnable is already expanded, if focusLine is inside run (RIGHT:40), X acts on run (F4)
    expect(
      pickFocusedHunkSymbolId({
        hunk,
        labelPaths,
        newOutline,
        expandedSymbols: [nextRunNew],
        focusLine: "RIGHT:40",
      }),
    ).toBe(runNew.id);

    // When focusLine is inside run and run is already expanded, X returns run.id to collapse it
    expect(
      pickFocusedHunkSymbolId({
        hunk,
        labelPaths,
        newOutline,
        expandedSymbols: [runNew],
        focusLine: "RIGHT:40",
      }),
    ).toBe(runNew.id);
  });

  it("getSymbolCoverageIndex.canExpand returns true only when lines are missing or container has unchanged members to fold", () => {
    const fnSym = sym("function", "retryPolicy", 10, 15);
    const fullyPresentHunk: DiffHunk = {
      header: "",
      oldStart: 10,
      newStart: 10,
      lines: Array.from({ length: 6 }, (_, i) => ctx(10 + i, 10 + i)),
    };
    const partialHunk: DiffHunk = {
      header: "",
      oldStart: 12,
      newStart: 12,
      lines: [ctx(12, 12), ctx(13, 13)],
    };

    // Partially visible function is expandable
    expect(getSymbolCoverageIndex({ hunks: [partialHunk] }).canExpand(fnSym)).toBe(true);

    // Fully visible function is inert
    expect(getSymbolCoverageIndex({ hunks: [fullyPresentHunk] }).canExpand(fnSym)).toBe(false);

    // Fully visible class with unchanged members is expandable (folds members)
    const constructorSym = sym("method", "constructor", 2, 5, [], 2);
    const saveSym = sym("method", "save", 6, 8, [], 6);
    const clsWithFoldable = sym("class", "Settings", 1, 9, [constructorSym, saveSym], 1);
    const clsOutline = makeOutline([clsWithFoldable]);
    const classHunkWithUnchanged: DiffHunk = {
      header: "",
      oldStart: 1,
      newStart: 1,
      lines: [
        ctx(1, 1),
        ctx(2, 2),
        ctx(3, 3),
        ctx(4, 4),
        ctx(5, 5),
        del(6),
        add(6),
        ctx(7, 7),
        ctx(8, 8),
        ctx(9, 9),
      ],
    };
    expect(
      getSymbolCoverageIndex({ hunks: [classHunkWithUnchanged], newOutline: clsOutline }).canExpand(
        clsWithFoldable,
      ),
    ).toBe(true);

    // Fully visible class where all members have changes is inert
    const allChangedHunk: DiffHunk = {
      header: "",
      oldStart: 1,
      newStart: 1,
      lines: [
        ctx(1, 1),
        add(2),
        ctx(3, 3),
        ctx(4, 4),
        ctx(5, 5),
        del(6),
        add(6),
        ctx(7, 7),
        ctx(8, 8),
        ctx(9, 9),
      ],
    };
    expect(
      getSymbolCoverageIndex({ hunks: [allChangedHunk], newOutline: clsOutline }).canExpand(
        clsWithFoldable,
      ),
    ).toBe(false);
  });

  it("pickFocusedHunkSymbolId does nothing on hunk with fully visible leaves or targets innermost expandable ancestor", () => {
    const fn1 = sym("function", "retryPolicy", 10, 15);
    const fn2 = sym("function", "cachePolicy", 16, 20);
    const outline = makeOutline([fn1, fn2]);
    const hunk: DiffHunk = {
      header: "",
      oldStart: 10,
      newStart: 10,
      lines: Array.from({ length: 11 }, (_, i) => (i === 2 ? add(12) : ctx(10 + i, 10 + i))),
    };
    const labelPaths = hunkLabel(outline, outline, hunk.lines);

    // All leaves fully visible and no ancestor: returns null
    expect(
      pickFocusedHunkSymbolId({
        hunk,
        labelPaths,
        newOutline: outline,
        expandedSymbols: [],
        focusLine: "RIGHT:12",
      }),
    ).toBeNull();

    expect(
      pickFocusedHunkSymbolId({
        hunk,
        labelPaths,
        newOutline: outline,
        expandedSymbols: [],
        focusLine: null,
      }),
    ).toBeNull();

    // When focused leaf is fully visible but enclosing class has missing lines, targets class
    const m1 = sym("method", "run", 10, 15);
    const cls = sym("class", "Runner", 1, 30, [m1]);
    const clsOutline = makeOutline([cls]);
    const clsHunk: DiffHunk = {
      header: "",
      oldStart: 10,
      newStart: 10,
      lines: Array.from({ length: 6 }, (_, i) => (i === 2 ? add(12) : ctx(10 + i, 10 + i))),
    };
    const clsLabelPaths = hunkLabel(clsOutline, clsOutline, clsHunk.lines);

    expect(
      pickFocusedHunkSymbolId({
        hunk: clsHunk,
        labelPaths: clsLabelPaths,
        newOutline: clsOutline,
        expandedSymbols: [],
        focusLine: "RIGHT:12",
      }),
    ).toBe(cls.id);
  });

  it("P1 perf: labelling + eligibility for 6,000 functions in a 30,000-line hunk completes in < 50ms, and remounting reuses index", () => {
    // 6,000 functions, each 5 lines, covering 1..30000
    const functionSymbols: OutlineSymbol[] = [];
    for (let i = 0; i < 6000; i++) {
      const start = i * 5 + 1;
      functionSymbols.push(sym("function", `fn${i}`, start, start + 4));
    }
    const outline30k = makeOutline(functionSymbols, "blob-30k");

    // 30,000-line hunk where all lines 1..30000 are present
    const hunk30kLines: DiffLine[] = [];
    for (let i = 1; i <= 30000; i++) {
      hunk30kLines.push(ctx(i, i));
    }
    const hunk30k: DiffHunk = {
      header: "export function fn0() {",
      oldStart: 1,
      newStart: 1,
      lines: hunk30kLines,
    };
    const hunks = [hunk30k];

    const start = performance.now();
    const index = getSymbolCoverageIndex({ hunks, newOutline: outline30k });
    let expandableCount = 0;
    for (const s of functionSymbols) {
      if (index.canExpand(s)) {
        expandableCount++;
      }
    }
    const elapsed = performance.now() - start;

    expect(expandableCount).toBe(0);
    expect(elapsed).toBeLessThan(50);

    // Remounting a header row queries the index again and reuses the exact same cached index:
    const remountIndex = getSymbolCoverageIndex({ hunks, newOutline: outline30k });
    expect(remountIndex).toBe(index);
  });

  it("folded hunks correctly identify visible methods as fully present instead of missing lines (Issue 2 regression)", () => {
    const constructorSym = sym("method", "constructor", 2, 30, [], 2);
    const runSym = sym("method", "run", 31, 35, [], 31);
    const schedulerClass = sym("class", "ReviewScheduler", 1, 50, [constructorSym, runSym], 1);
    const outline = makeOutline([schedulerClass]);

    // Hunk where constructor (lines 2..30) was folded out, leaving line 1 and lines 31..35
    const foldedHunk: DiffHunk = {
      header: "export class ReviewScheduler {",
      oldStart: 1,
      newStart: 1,
      lines: [ctx(1, 1), ctx(31, 31), add(32), ctx(33, 33), ctx(34, 34), ctx(35, 35)],
    };

    // run (31..35) is fully present in foldedHunk.lines
    const index = getSymbolCoverageIndex({ hunks: [foldedHunk], newOutline: outline });
    expect(index.isRangeFullyPresent(31, 35)).toBe(true);
    expect(index.countMissingLines(runSym)).toBe(0);
    expect(index.canExpand(runSym)).toBe(false);

    // When ReviewScheduler is already expanded, pressing X on line 32 (inside run)
    // collapses ReviewScheduler instead of erroneously picking run
    const labelPaths = hunkLabel(outline, outline, foldedHunk.lines);
    const target = pickFocusedHunkSymbolId({
      hunk: foldedHunk,
      labelPaths,
      newOutline: outline,
      expandedSymbols: [schedulerClass],
      focusLine: "RIGHT:32",
    });
    expect(target).toBe(schedulerClass.id);
  });

  it("evaluates container eligibility with pinnedLineKeys constraints (Issue 3 regression)", () => {
    const constructorSym = sym("method", "constructor", 2, 5, [], 2);
    const saveSym = sym("method", "save", 6, 8, [], 6);
    const settingsCls = sym("class", "Settings", 1, 9, [constructorSym, saveSym], 1);
    const outline = makeOutline([settingsCls]);

    const fullHunk: DiffHunk = {
      header: "export class Settings {",
      oldStart: 1,
      newStart: 1,
      lines: [
        ctx(1, 1),
        ctx(2, 2),
        ctx(3, 3),
        ctx(4, 4),
        ctx(5, 5),
        del(6),
        add(6),
        ctx(7, 7),
        ctx(8, 8),
        ctx(9, 9),
      ],
    };

    // Unpinned: constructor (2..5) is unchanged, so Settings can fold and is expandable
    const unpinnedIndex = getSymbolCoverageIndex({ hunks: [fullHunk], newOutline: outline });
    expect(unpinnedIndex.canExpand(settingsCls)).toBe(true);

    // Pinned: thread on RIGHT:3 prevents constructor from folding.
    // Since save has changes and constructor is pinned, nothing can fold -> Settings is inert!
    const pinnedKeys = new Set(["RIGHT:3"]);
    const pinnedIndex = getSymbolCoverageIndex({
      hunks: [fullHunk],
      newOutline: outline,
      pinnedLineKeys: pinnedKeys,
    });
    expect(pinnedIndex.canExpand(settingsCls)).toBe(false);

    const labelPaths = hunkLabel(outline, outline, fullHunk.lines);
    const target = pickFocusedHunkSymbolId({
      hunk: fullHunk,
      labelPaths,
      newOutline: outline,
      expandedSymbols: [],
      focusLine: "RIGHT:6",
      pinnedLineKeys: pinnedKeys,
    });
    // With constructor pinned, neither save nor Settings can expand -> returns null
    expect(target).toBeNull();
  });

  it("foldability propagation uses the same traversal as computeContainerFolds (Issue 2 regression)", () => {
    // Outer (class) -> changed factory method (method) -> Inner class (class) -> unchanged method (method)
    const unchangedMethod = sym("method", "run", 12, 18, [], 12);
    const innerClass = sym("class", "Inner", 11, 20, [unchangedMethod], 11);
    const changedFactory = sym("method", "createFactory", 5, 25, [innerClass], 5);
    const outerClass = sym("class", "Outer", 1, 30, [changedFactory], 1);
    const outline = makeOutline([outerClass, innerClass]);

    const hunk: DiffHunk = {
      header: "export class Outer {",
      oldStart: 1,
      newStart: 1,
      lines: Array.from({ length: 30 }, (_, i) => {
        const line = i + 1;
        // Line 6 has an addition -> changedFactory is changed!
        if (line === 6) return add(6);
        return ctx(line, line);
      }),
    };

    // computeContainerFolds([outerClass]) produces NO folds because its traversal
    // stops at changedFactory (kind is "method", not a container):
    const outerFolds = computeContainerFolds([hunk], [outerClass], new Set());
    expect(outerFolds.foldsByRightLine.size).toBe(0);
    expect(outerFolds.foldableContainerIds.has(outerClass.id)).toBe(false);

    // computeContainerFolds([innerClass]) DOES produce a fold for unchangedMethod:
    const innerFolds = computeContainerFolds([hunk], [innerClass], new Set());
    expect(innerFolds.foldsByRightLine.size).toBe(1);
    expect(innerFolds.foldableContainerIds.has(innerClass.id)).toBe(true);

    // Coverage index MUST agree with computeContainerFolds:
    // Outer is NOT expandable, while Inner IS expandable
    const index = getSymbolCoverageIndex({ hunks: [hunk], newOutline: outline });
    expect(index.canExpand(outerClass)).toBe(false);
    expect(index.canExpand(innerClass)).toBe(true);
  });

  it("unfolds an unchanged member when unfoldLineKeys targets a body line, while keeping its header toggle", () => {
    const unchangedMethod = sym("method", "helper", 12, 18, [], 12);
    const container = sym("class", "Widget", 1, 20, [unchangedMethod], 1);
    const hunk: DiffHunk = {
      header: "export class Widget {",
      oldStart: 1,
      newStart: 1,
      lines: Array.from({ length: 20 }, (_, i) => (i + 1 === 5 ? add(5) : ctx(i + 1, i + 1))),
    };

    // Focusing the header row itself (line 12) keeps the member folded so fold toggle still works
    const onHeader = computeContainerFolds(
      [hunk],
      [container],
      new Set(),
      null,
      undefined,
      new Set(["RIGHT:12"]),
    );
    expect(onHeader.foldsByRightLine.get(12)?.folded).toBe(true);
    expect(onHeader.hiddenRightLines.has(15)).toBe(true);

    // Jumping/restoring to a hidden body line (line 15 > headerEndLine 12) unfolds the body
    const inBody = computeContainerFolds(
      [hunk],
      [container],
      new Set(),
      null,
      undefined,
      new Set(["RIGHT:15"]),
    );
    expect(inBody.foldsByRightLine.get(12)?.folded).toBe(false);
    expect(inBody.hiddenRightLines.size).toBe(0);
  });
});
