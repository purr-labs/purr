import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useRef, type ReactNode, type RefObject } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CodeMove, DiffLine, MovedSinceReview } from "@purr/api-types";
import {
  MoveIndexStatusBanner,
  MoveMarkerRow,
  MoveContext,
  SinceReviewMarkerRow,
  SplitMoveMarkers,
  UnifiedMoveMarkers,
  useMoveFrameAttrs,
  useMoveHoverPairing,
  groupSourceMoves,
  groupTargetMoves,
  formatLocation,
  formatDestinations,
  formatSources,
  formatTogetherWith,
  type MoveContextValue,
} from "./MoveMarkers.tsx";
import type { MoveCoverageInfo } from "../lib/moveReview.ts";
import * as actions from "../actions.ts";
import { isMoveHovered } from "../test/moveFixtures.tsx";

const NO_FRAMES: MoveContextValue["fileMoves"]["frames"] = {
  source: new Map(),
  target: new Map(),
};

const makeCoverage = (
  srcCovered: number,
  srcTotal: number,
  tgtCovered: number,
  tgtTotal: number,
): MoveCoverageInfo => ({
  source: {
    path: "src/old.ts",
    canonicalPath: "src/old.ts",
    oldPath: null,
    isFileReviewed: false,
    coveredLines: new Set(Array.from({ length: srcCovered }, (_, i) => i + 1)),
    totalLines: srcTotal,
    coveredCount: srcCovered,
  },
  target: {
    path: "src/new.ts",
    canonicalPath: "src/new.ts",
    oldPath: null,
    isFileReviewed: false,
    coveredLines: new Set(Array.from({ length: tgtCovered }, (_, i) => i + 1)),
    totalLines: tgtTotal,
    coveredCount: tgtCovered,
  },
  totalLines: srcTotal + tgtTotal,
  totalCovered: srcCovered + tgtCovered,
  state:
    srcCovered + tgtCovered === srcTotal + tgtTotal
      ? "checked"
      : srcCovered + tgtCovered > 0
        ? "partial"
        : "unchecked",
});

const renderWithCoverage = (
  move: CodeMove,
  role: "source" | "target",
  coverage: MoveCoverageInfo | undefined,
) => {
  const moveContext: MoveContextValue = {
    fileMoves: {
      sources: new Map(),
      targets: new Map(),
      sourceRangeLines: new Set(),
      targetRangeLines: new Set(),
      all: [move],
      frames: NO_FRAMES,
      paths: { source: null, target: null },
    },
    onCompare: vi.fn(),
    base: "base1",
    head: "head1",
    coverageFor: coverage ? () => coverage : undefined,
  };

  return render(
    <MoveContext.Provider value={moveContext}>
      <table>
        <tbody>
          <MoveMarkerRow move={move} role={role} columns={4} onCompare={moveContext.onCompare} />
        </tbody>
      </table>
    </MoveContext.Provider>,
  );
};

describe("MoveMarkerRow", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const sourceMove: CodeMove = {
    id: "m-src",
    kind: "exact",
    source: { path: "src/old.ts", startLine: 10, endLine: 15 },
    target: { path: "src/new.ts", startLine: 30, endLine: 35 },
  };

  const targetMove: CodeMove = {
    id: "m-tgt",
    kind: "edited",
    source: { path: "src/old.ts", startLine: 10, endLine: 15 },
    target: { path: "src/new.ts", startLine: 30, endLine: 35 },
  };

  it("renders source marker with destination info and actions", () => {
    const onCompare = vi.fn();
    const jumpSpy = vi.spyOn(actions, "jumpToMoveLocation").mockImplementation(() => {});

    render(
      <table>
        <tbody>
          <MoveMarkerRow move={sourceMove} role="source" columns={3} onCompare={onCompare} />
        </tbody>
      </table>,
    );

    expect(screen.getByText(/Moved to/i)).toBeTruthy();
    expect(screen.getByText(/src\/new\.ts:30–35/)).toBeTruthy();
    expect(screen.getByText(/Moved unchanged/i)).toBeTruthy();

    const compareBtn = screen.getByRole("button", { name: /compare/i });
    fireEvent.click(compareBtn);
    expect(onCompare).toHaveBeenCalledWith(sourceMove, expect.anything());

    const destBtn = screen.getByRole("button", { name: /go to destination/i });
    fireEvent.click(destBtn);
    expect(jumpSpy).toHaveBeenCalledWith(sourceMove.target, "RIGHT");
  });

  it("renders target marker with source info and actions", () => {
    const onCompare = vi.fn();
    const jumpSpy = vi.spyOn(actions, "jumpToMoveLocation").mockImplementation(() => {});

    render(
      <table>
        <tbody>
          <MoveMarkerRow move={targetMove} role="target" columns={4} onCompare={onCompare} />
        </tbody>
      </table>,
    );

    expect(screen.getByText(/Moved from/i)).toBeTruthy();
    expect(screen.getByText(/src\/old\.ts:10–15/)).toBeTruthy();
    expect(screen.getByText(/Moved with changes/i)).toBeTruthy();

    const sourceBtn = screen.getByRole("button", { name: /go to source/i });
    fireEvent.click(sourceBtn);
    expect(jumpSpy).toHaveBeenCalledWith(targetMove.source, "LEFT");
  });

  it("same-file move reads 'Moved from lines 4–9' / 'Moved to lines 35–40' and contains no path", () => {
    const sameFileMove: CodeMove = {
      id: "m-same",
      kind: "exact",
      source: { path: "src/config/parse.ts", startLine: 4, endLine: 9 },
      target: { path: "src/config/parse.ts", startLine: 35, endLine: 40 },
    };

    const { unmount: unmountSource } = render(
      <table>
        <tbody>
          <MoveMarkerRow move={sameFileMove} role="source" columns={3} onCompare={vi.fn()} />
        </tbody>
      </table>,
    );
    expect(screen.getByText("Moved to lines 35–40")).toBeTruthy();
    expect(screen.queryByText(/src\/config\/parse\.ts/)).toBeNull();
    unmountSource();

    render(
      <table>
        <tbody>
          <MoveMarkerRow move={sameFileMove} role="target" columns={4} onCompare={vi.fn()} />
        </tbody>
      </table>,
    );
    expect(screen.getByText("Moved from lines 4–9")).toBeTruthy();
    expect(screen.queryByText(/src\/config\/parse\.ts/)).toBeNull();
  });

  it("cross-file move still reads 'Moved from src/a.ts:4–9'", () => {
    const crossMove: CodeMove = {
      id: "m-cross",
      kind: "exact",
      source: { path: "src/a.ts", startLine: 4, endLine: 9 },
      target: { path: "src/b.ts", startLine: 35, endLine: 40 },
    };

    render(
      <table>
        <tbody>
          <MoveMarkerRow move={crossMove} role="target" columns={4} onCompare={vi.fn()} />
        </tbody>
      </table>,
    );
    expect(screen.getByText("Moved from src/a.ts:4–9")).toBeTruthy();
  });

  it("single-line range reads 'line 4'", () => {
    const singleLineMove: CodeMove = {
      id: "m-single",
      kind: "exact",
      source: { path: "src/a.ts", startLine: 4, endLine: 4 },
      target: { path: "src/a.ts", startLine: 35, endLine: 35 },
    };

    const { unmount: unmountSource } = render(
      <table>
        <tbody>
          <MoveMarkerRow move={singleLineMove} role="source" columns={3} onCompare={vi.fn()} />
        </tbody>
      </table>,
    );
    expect(screen.getByText("Moved to line 35")).toBeTruthy();
    unmountSource();

    render(
      <table>
        <tbody>
          <MoveMarkerRow move={singleLineMove} role="target" columns={4} onCompare={vi.fn()} />
        </tbody>
      </table>,
    );
    expect(screen.getByText("Moved from line 4")).toBeTruthy();
  });

  it("since-review marker: same-file witness reads 'Moved from lines 4–9'", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const witness: MovedSinceReview = {
      id: "w-same",
      reviewedAt: "aaaa111122223333444455556666777788889999",
      comparison: { base: "aaaa111122223333444455556666777788889999", head: "head-sha" },
      source: { path: "src/config/parse.ts", startLine: 4, endLine: 9 },
      reviewed: [[4, 9]],
      target: { path: "src/config/parse.ts", startLine: 35, endLine: 40 },
      changed: [[35, 40]],
      allChanges: { base: "base-sha", head: "head-sha" },
      anchorLine: 35,
    };

    render(
      <QueryClientProvider client={client}>
        <table>
          <tbody>
            <SinceReviewMarkerRow witness={witness} columns={4} />
          </tbody>
        </table>
      </QueryClientProvider>,
    );
    expect(screen.getByText("Moved from lines 4–9")).toBeTruthy();
    expect(screen.queryByText(/src\/config\/parse\.ts/)).toBeNull();
  });

  describe("duplicated code (1 -> N copy groups)", () => {
    const copyMoveA: CodeMove = {
      id: "m-copy-1",
      kind: "exact",
      source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
      target: { path: "src/destA.ts", startLine: 30, endLine: 40 },
      groupId: "group-1",
      groupSize: 2,
    };

    const copyMoveB: CodeMove = {
      id: "m-copy-2",
      kind: "exact",
      source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
      target: { path: "src/destB.ts", startLine: 50, endLine: 60 },
      groupId: "group-1",
      groupSize: 2,
    };

    it("renders single-destination move exactly as before — no 'copied' wording, no menu, no extra elements", () => {
      const onCompare = vi.fn();
      render(
        <table>
          <tbody>
            <MoveMarkerRow move={sourceMove} role="source" columns={3} onCompare={onCompare} />
          </tbody>
        </table>,
      );

      // Verify exact wording
      expect(screen.getByText("Moved to src/new.ts:30–35")).toBeTruthy();
      expect(screen.getByText("Moved unchanged")).toBeTruthy();
      expect(screen.queryByText(/copied/i)).toBeNull();

      // Verify plain buttons, no dropdown menu triggers or popups
      const compareBtn = screen.getByRole("button", { name: /^compare$/i });
      expect(compareBtn).toBeTruthy();
      expect(compareBtn.getAttribute("aria-haspopup")).toBeNull();

      const destBtn = screen.getByRole("button", { name: /^go to destination$/i });
      expect(destBtn).toBeTruthy();
      expect(destBtn.getAttribute("aria-haspopup")).toBeNull();
      expect(screen.queryByRole("menu")).toBeNull();
    });

    it("a two-destination group renders ONE marker at the source naming both destinations, and one marker at each destination pointing back", () => {
      const onCompare = vi.fn();

      // 1. Source marker
      const { unmount: unmountSource } = render(
        <table>
          <tbody>
            <MoveMarkerRow
              move={copyMoveA}
              groupMoves={[copyMoveA, copyMoveB]}
              role="source"
              columns={3}
              onCompare={onCompare}
            />
          </tbody>
        </table>,
      );

      // Exactly one marker row at source
      expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
      expect(screen.getByText("Copied to src/destA.ts:30–40, src/destB.ts:50–60")).toBeTruthy();
      expect(screen.getByText("Copied unchanged")).toBeTruthy();
      unmountSource();

      // 2. Destination A marker pointing back with also-in note
      const moveContext: MoveContextValue = {
        fileMoves: {
          sources: new Map(),
          targets: new Map([[30, [copyMoveA]]]),
          sourceRangeLines: new Set(),
          targetRangeLines: new Set([30, 31]),
          all: [copyMoveA],
          frames: NO_FRAMES,
          paths: { source: null, target: null },
        },
        onCompare,
        base: "b1",
        head: "h1",
        allMoves: [copyMoveA, copyMoveB],
      };

      const { unmount: unmountDestA } = render(
        <MoveContext.Provider value={moveContext}>
          <table>
            <tbody>
              <MoveMarkerRow move={copyMoveA} role="target" columns={3} onCompare={onCompare} />
            </tbody>
          </table>
        </MoveContext.Provider>,
      );

      expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
      expect(
        screen.getByText("Copied from src/shared.ts:10–20 (also in src/destB.ts)"),
      ).toBeTruthy();
      expect(screen.getByText("Copied unchanged")).toBeTruthy();
      unmountDestA();

      // 3. Destination B marker pointing back with also-in note
      render(
        <MoveContext.Provider value={moveContext}>
          <table>
            <tbody>
              <MoveMarkerRow move={copyMoveB} role="target" columns={3} onCompare={onCompare} />
            </tbody>
          </table>
        </MoveContext.Provider>,
      );

      expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
      expect(
        screen.getByText("Copied from src/shared.ts:10–20 (also in src/destA.ts)"),
      ).toBeTruthy();
      expect(screen.getByText("Copied unchanged")).toBeTruthy();
    });

    it("copy group with one same-file and one other-file destination renders 'Copied to lines 10–12, src/b.ts:3–5'", () => {
      const copySame: CodeMove = {
        id: "m-copy-same",
        kind: "exact",
        source: { path: "src/a.ts", startLine: 1, endLine: 2 },
        target: { path: "src/a.ts", startLine: 10, endLine: 12 },
        groupId: "group-mix",
        groupSize: 2,
        groupRole: "source",
      };
      const copyOther: CodeMove = {
        id: "m-copy-other",
        kind: "exact",
        source: { path: "src/a.ts", startLine: 1, endLine: 2 },
        target: { path: "src/b.ts", startLine: 3, endLine: 5 },
        groupId: "group-mix",
        groupSize: 2,
        groupRole: "source",
      };

      render(
        <table>
          <tbody>
            <MoveMarkerRow
              move={copySame}
              groupMoves={[copySame, copyOther]}
              role="source"
              columns={3}
              onCompare={vi.fn()}
            />
          </tbody>
        </table>,
      );

      expect(screen.getByText("Copied to lines 10–12, src/b.ts:3–5")).toBeTruthy();
    });

    it("copy group destination in same file with another same-file destination notes 'also at lines a–b'", () => {
      const copySame1: CodeMove = {
        id: "m-copy-s1",
        kind: "exact",
        source: { path: "src/a.ts", startLine: 1, endLine: 2 },
        target: { path: "src/a.ts", startLine: 10, endLine: 12 },
        groupId: "group-same-both",
        groupSize: 2,
        groupRole: "source",
      };
      const copySame2: CodeMove = {
        id: "m-copy-s2",
        kind: "exact",
        source: { path: "src/a.ts", startLine: 1, endLine: 2 },
        target: { path: "src/a.ts", startLine: 20, endLine: 22 },
        groupId: "group-same-both",
        groupSize: 2,
        groupRole: "source",
      };

      const moveContext: MoveContextValue = {
        fileMoves: {
          sources: new Map(),
          targets: new Map([[10, [copySame1]]]),
          sourceRangeLines: new Set(),
          targetRangeLines: new Set([10, 11, 12]),
          all: [copySame1, copySame2],
          frames: NO_FRAMES,
          paths: { source: null, target: null },
        },
        onCompare: vi.fn(),
        base: "b1",
        head: "h1",
        allMoves: [copySame1, copySame2],
      };

      render(
        <MoveContext.Provider value={moveContext}>
          <table>
            <tbody>
              <MoveMarkerRow move={copySame1} role="target" columns={3} onCompare={vi.fn()} />
            </tbody>
          </table>
        </MoveContext.Provider>,
      );
      expect(screen.getByText("Copied from lines 1–2 (also at lines 20–22)")).toBeTruthy();
    });

    it("UnifiedMoveMarkers renders ONE marker at the source for a copy group with multiple destinations", () => {
      const onCompare = vi.fn();
      const moveContext: MoveContextValue = {
        fileMoves: {
          sources: new Map([[10, [copyMoveA, copyMoveB]]]),
          targets: new Map(),
          sourceRangeLines: new Set([10, 11]),
          targetRangeLines: new Set(),
          all: [copyMoveA, copyMoveB],
          frames: NO_FRAMES,
          paths: { source: null, target: null },
        },
        onCompare,
        base: "b1",
        head: "h1",
        allMoves: [copyMoveA, copyMoveB],
      };

      const line: DiffLine = {
        type: "del",
        oldNumber: 10,
        newNumber: null,
        text: "deleted line",
      };

      render(
        <MoveContext.Provider value={moveContext}>
          <table>
            <tbody>
              <UnifiedMoveMarkers line={line} columns={3} />
            </tbody>
          </table>
        </MoveContext.Provider>,
      );

      // Only 1 marker row rendered for line 10 even though there are 2 destination moves
      expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
      expect(screen.getByText("Copied to src/destA.ts:30–40, src/destB.ts:50–60")).toBeTruthy();
    });

    it("Compare from a multi-destination marker offers a choice and opens the chosen pair", () => {
      const onCompare = vi.fn();

      render(
        <table>
          <tbody>
            <MoveMarkerRow
              move={copyMoveA}
              groupMoves={[copyMoveA, copyMoveB]}
              role="source"
              columns={3}
              onCompare={onCompare}
            />
          </tbody>
        </table>,
      );

      const compareTrigger = screen.getByRole("button", { name: /^compare$/i });
      expect(compareTrigger).toBeTruthy();

      // Open the compare destination menu
      fireEvent.click(compareTrigger);

      // Menu should display choices for each destination
      expect(screen.getByRole("menu")).toBeTruthy();
      const optionA = screen.getByText("src/destA.ts:30–40");
      const optionB = screen.getByText("src/destB.ts:50–60");
      expect(optionA).toBeTruthy();
      expect(optionB).toBeTruthy();

      // Select destination B
      fireEvent.click(optionB);
      expect(onCompare).toHaveBeenCalledWith(copyMoveB, expect.anything());
    });

    it("a pair carrying only the NEW fields (groupId / groupRole / groupSize, no copy*) is handled correctly", () => {
      const onCompare = vi.fn();

      const newFieldMoveA: CodeMove = {
        id: "m-new-1",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destA.ts", startLine: 30, endLine: 40 },
        groupId: "group-new-schema",
        groupRole: "source",
        groupSize: 2,
      };
      const newFieldMoveB: CodeMove = {
        id: "m-new-2",
        kind: "exact",
        source: { path: "src/shared.ts", startLine: 10, endLine: 20 },
        target: { path: "src/destB.ts", startLine: 50, endLine: 60 },
        groupId: "group-new-schema",
        groupRole: "source",
        groupSize: 2,
      };

      // 1. Source grouping
      const grouped = groupSourceMoves([newFieldMoveA, newFieldMoveB]);
      expect(grouped).toHaveLength(1);
      expect(grouped[0]!.groupMoves).toHaveLength(2);

      // 2. Source marker render: names both destinations, badge says Copied unchanged
      const { unmount } = render(
        <table>
          <tbody>
            <MoveMarkerRow
              move={newFieldMoveA}
              groupMoves={[newFieldMoveA, newFieldMoveB]}
              role="source"
              columns={3}
              onCompare={onCompare}
            />
          </tbody>
        </table>,
      );

      expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
      expect(screen.getByText("Copied to src/destA.ts:30–40, src/destB.ts:50–60")).toBeTruthy();
      expect(screen.getByText("Copied unchanged")).toBeTruthy();
      unmount();

      // 3. Destination marker render: points back to source with also-in note
      const moveContext: MoveContextValue = {
        fileMoves: {
          sources: new Map(),
          targets: new Map([[30, [newFieldMoveA]]]),
          sourceRangeLines: new Set(),
          targetRangeLines: new Set([30, 31]),
          all: [newFieldMoveA],
          frames: NO_FRAMES,
          paths: { source: null, target: null },
        },
        onCompare,
        base: "b1",
        head: "h1",
        allMoves: [newFieldMoveA, newFieldMoveB],
      };

      render(
        <MoveContext.Provider value={moveContext}>
          <table>
            <tbody>
              <MoveMarkerRow move={newFieldMoveA} role="target" columns={3} onCompare={onCompare} />
            </tbody>
          </table>
        </MoveContext.Provider>,
      );

      expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
      expect(
        screen.getByText("Copied from src/shared.ts:10–20 (also in src/destB.ts)"),
      ).toBeTruthy();
      expect(screen.getByText("Copied unchanged")).toBeTruthy();
    });

    it("the retired copy* aliases are gone from web/src", async () => {
      // This guard replaced one asserting nothing read the compatibility aliases.
      // They have since been deleted from CodeMove outright, so the compiler enforces
      // that; what is worth guarding now is that nobody reintroduces a second name for
      // a value the group fields already carry. Two names for one value is how the
      // baseRev/headRev drift started.
      const fs = await import("node:fs");
      const pathModule = await import("node:path");

      const webSrcDir = pathModule.resolve(import.meta.dirname, "..");
      const walk = (dir: string): string[] => {
        const files: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = pathModule.join(dir, entry.name);
          if (entry.isDirectory()) {
            files.push(...walk(full));
          } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
            files.push(full);
          }
        }
        return files;
      };

      const violations: string[] = [];
      for (const file of walk(webSrcDir)) {
        // this file states the forbidden names in order to forbid them
        if (file.endsWith("MoveMarkers.test.tsx")) continue;
        const lines = fs.readFileSync(file, "utf-8").split("\n");
        lines.forEach((line, idx) => {
          if (/copyGroupId|copyTargetCount/.test(line)) {
            violations.push(`${pathModule.relative(webSrcDir, file)}:${idx + 1}: ${line.trim()}`);
          }
        });
      }

      expect(violations).toEqual([]);
    });
  });

  describe("fan-in code consolidation (N sources -> 1 target)", () => {
    const fanIn2A: CodeMove = {
      id: "m-fan-in-1",
      kind: "exact",
      source: { path: "src/priority-a.ts", startLine: 3, endLine: 11 },
      target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 },
      groupId: "fan-in-grp-1",
      groupRole: "target",
      groupSize: 2,
    };
    const fanIn2B: CodeMove = {
      id: "m-fan-in-2",
      kind: "exact",
      source: { path: "src/priority-b.ts", startLine: 7, endLine: 15 },
      target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 },
      groupId: "fan-in-grp-1",
      groupRole: "target",
      groupSize: 2,
    };

    const fanIn3A: CodeMove = {
      id: "m-fan-in-3a",
      kind: "exact",
      source: { path: "src/priority-a.ts", startLine: 3, endLine: 11 },
      target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 },
      groupId: "fan-in-grp-2",
      groupRole: "target",
      groupSize: 3,
    };
    const fanIn3B: CodeMove = {
      id: "m-fan-in-3b",
      kind: "edited",
      source: { path: "src/priority-b.ts", startLine: 7, endLine: 15 },
      target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 },
      groupId: "fan-in-grp-2",
      groupRole: "target",
      groupSize: 3,
    };
    const fanIn3C: CodeMove = {
      id: "m-fan-in-3c",
      kind: "exact",
      source: { path: "src/priority-c.ts", startLine: 20, endLine: 28 },
      target: { path: "src/priority-shared.ts", startLine: 4, endLine: 12 },
      groupId: "fan-in-grp-2",
      groupRole: "target",
      groupSize: 3,
    };

    describe("formatting helpers", () => {
      it("formatLocation returns lines when inPath matches, line when single line, and path:range otherwise", () => {
        expect(formatLocation({ path: "src/a.ts", startLine: 4, endLine: 9 }, "src/a.ts")).toBe(
          "lines 4–9",
        );
        expect(formatLocation({ path: "src/a.ts", startLine: 4, endLine: 4 }, "src/a.ts")).toBe(
          "line 4",
        );
        expect(formatLocation({ path: "src/a.ts", startLine: 4, endLine: 9 }, "src/b.ts")).toBe(
          "src/a.ts:4–9",
        );
        expect(formatLocation({ path: "src/a.ts", startLine: 4, endLine: 9 })).toBe("src/a.ts:4–9");
      });

      it("formatDestinations formats mixed same-file and other-file destinations", () => {
        expect(
          formatDestinations(
            [
              { path: "src/a.ts", startLine: 10, endLine: 12 },
              { path: "src/b.ts", startLine: 3, endLine: 5 },
            ],
            2,
            "src/a.ts",
          ),
        ).toBe("lines 10–12, src/b.ts:3–5");
      });

      it("formatSources formats same-file sources as lines only", () => {
        expect(
          formatSources(
            [
              { path: "src/a.ts", startLine: 3, endLine: 11 },
              { path: "src/b.ts", startLine: 7, endLine: 15 },
            ],
            undefined,
            "src/a.ts",
          ),
        ).toBe("lines 3–11, src/b.ts:7–15");
      });

      it("formatTogetherWith formats same-file sibling as lines only", () => {
        expect(
          formatTogetherWith([{ path: "src/a.ts", startLine: 7, endLine: 15 }], 1, "src/a.ts"),
        ).toBe("together with lines 7–15");
      });

      it("formatSources formats 2 sources correctly", () => {
        expect(formatSources([fanIn2A.source, fanIn2B.source])).toBe(
          "src/priority-a.ts:3–11, src/priority-b.ts:7–15",
        );
      });

      it("formatSources formats 3 sources correctly", () => {
        expect(formatSources([fanIn3A.source, fanIn3B.source, fanIn3C.source])).toBe(
          "src/priority-a.ts:3–11, src/priority-b.ts:7–15, src/priority-c.ts:20–28",
        );
      });

      it("formatTogetherWith formats 1 sibling correctly (2-source group)", () => {
        expect(formatTogetherWith([fanIn2B.source])).toBe("together with src/priority-b.ts");
      });

      it("formatTogetherWith formats 2 siblings with bounded summarization (3-source group)", () => {
        expect(formatTogetherWith([fanIn3B.source, fanIn3C.source])).toBe(
          "together with src/priority-b.ts, and 1 other",
        );
      });

      it("formatTogetherWith formats 3 siblings with bounded summarization (4-source group)", () => {
        expect(
          formatTogetherWith([{ path: "src/b.ts" }, { path: "src/c.ts" }, { path: "src/d.ts" }]),
        ).toBe("together with src/b.ts, and 2 others");
      });
    });

    describe("groupTargetMoves", () => {
      it("groups fan-in target moves sharing groupId into a single primary item", () => {
        const grouped = groupTargetMoves([fanIn2A, fanIn2B]);
        expect(grouped).toHaveLength(1);
        expect(grouped[0]!.primary.id).toBe("m-fan-in-1");
        expect(grouped[0]!.groupMoves).toHaveLength(2);
      });

      it("keeps non-fan-in moves standalone", () => {
        const standalone: CodeMove = {
          id: "m-solo",
          kind: "exact",
          source: { path: "src/a.ts", startLine: 1, endLine: 5 },
          target: { path: "src/b.ts", startLine: 1, endLine: 5 },
        };
        const grouped = groupTargetMoves([standalone]);
        expect(grouped).toHaveLength(1);
        expect(grouped[0]!.primary.id).toBe("m-solo");
        expect(grouped[0]!.groupMoves).toHaveLength(1);
      });
    });

    describe("target marker (verdict)", () => {
      it("renders ONE verdict marker naming all sources for a 2-source consolidation", () => {
        const onCompare = vi.fn();
        const jumpSpy = vi.spyOn(actions, "jumpToMoveLocation").mockImplementation(() => {});

        render(
          <table>
            <tbody>
              <MoveMarkerRow
                move={fanIn2A}
                groupMoves={[fanIn2A, fanIn2B]}
                role="target"
                columns={3}
                onCompare={onCompare}
              />
            </tbody>
          </table>,
        );

        expect(
          screen.getByText("Consolidated from src/priority-a.ts:3–11, src/priority-b.ts:7–15"),
        ).toBeTruthy();
        expect(screen.getByText("Consolidated unchanged")).toBeTruthy();

        // Compare ▾ menu provides choices for each source
        const compareTrigger = screen.getByRole("button", { name: /^compare$/i });
        fireEvent.click(compareTrigger);
        expect(screen.getByRole("menu")).toBeTruthy();
        expect(screen.getByText("src/priority-a.ts:3–11")).toBeTruthy();
        expect(screen.getByText("src/priority-b.ts:7–15")).toBeTruthy();

        // Select source B to compare
        fireEvent.click(screen.getByText("src/priority-b.ts:7–15"));
        expect(onCompare).toHaveBeenCalledWith(fanIn2B, expect.anything());

        // Go to source ▾ menu provides choices for jumping
        const jumpTrigger = screen.getByRole("button", { name: /^go to source$/i });
        fireEvent.click(jumpTrigger);
        expect(screen.getByRole("menu")).toBeTruthy();
        fireEvent.click(screen.getAllByText("src/priority-b.ts:7–15")[0]!);
        expect(jumpSpy).toHaveBeenCalledWith(fanIn2B.source, "LEFT");
      });

      it("renders verdict naming all sources and reflects changes for a 3-source consolidation", () => {
        render(
          <table>
            <tbody>
              <MoveMarkerRow
                move={fanIn3A}
                groupMoves={[fanIn3A, fanIn3B, fanIn3C]}
                role="target"
                columns={3}
                onCompare={vi.fn()}
              />
            </tbody>
          </table>,
        );

        expect(
          screen.getByText(
            "Consolidated from src/priority-a.ts:3–11, src/priority-b.ts:7–15, src/priority-c.ts:20–28",
          ),
        ).toBeTruthy();
        // Since fanIn3B is edited, the verdict indicates consolidated with changes
        expect(screen.getByText("Consolidated with changes")).toBeTruthy();
      });
    });

    describe("source markers (leaves)", () => {
      it("renders informative source marker for 2-source group naming target and sibling", () => {
        const onCompare = vi.fn();
        const jumpSpy = vi.spyOn(actions, "jumpToMoveLocation").mockImplementation(() => {});

        const moveContext: MoveContextValue = {
          fileMoves: {
            sources: new Map([[3, [fanIn2A]]]),
            targets: new Map(),
            sourceRangeLines: new Set([3, 4]),
            targetRangeLines: new Set(),
            all: [fanIn2A],
            frames: NO_FRAMES,
            paths: { source: null, target: null },
          },
          onCompare,
          base: "b1",
          head: "h1",
          allMoves: [fanIn2A, fanIn2B],
        };

        render(
          <MoveContext.Provider value={moveContext}>
            <table>
              <tbody>
                <MoveMarkerRow
                  move={fanIn2A}
                  groupMoves={[fanIn2A, fanIn2B]}
                  role="source"
                  columns={3}
                  onCompare={onCompare}
                />
              </tbody>
            </table>
          </MoveContext.Provider>,
        );

        expect(
          screen.getByText(
            "Consolidated into src/priority-shared.ts:4–12, together with src/priority-b.ts",
          ),
        ).toBeTruthy();
        expect(screen.getByText("Consolidated unchanged")).toBeTruthy();

        // Direct compare and go-to actions on leaf
        const compareBtn = screen.getByRole("button", { name: "Compare" });
        fireEvent.click(compareBtn);
        expect(onCompare).toHaveBeenCalledWith(fanIn2A, expect.anything());

        const destBtn = screen.getByRole("button", { name: "Go to destination" });
        fireEvent.click(destBtn);
        expect(jumpSpy).toHaveBeenCalledWith(fanIn2A.target, "RIGHT");
      });

      it("renders informative source marker for 3-source group with bounded summarization", () => {
        const onCompare = vi.fn();
        const moveContext: MoveContextValue = {
          fileMoves: {
            sources: new Map([[3, [fanIn3A]]]),
            targets: new Map(),
            sourceRangeLines: new Set([3, 4]),
            targetRangeLines: new Set(),
            all: [fanIn3A],
            frames: NO_FRAMES,
            paths: { source: null, target: null },
          },
          onCompare,
          base: "b1",
          head: "h1",
          allMoves: [fanIn3A, fanIn3B, fanIn3C],
        };

        render(
          <MoveContext.Provider value={moveContext}>
            <table>
              <tbody>
                <MoveMarkerRow
                  move={fanIn3A}
                  groupMoves={[fanIn3A, fanIn3B, fanIn3C]}
                  role="source"
                  columns={3}
                  onCompare={onCompare}
                />
              </tbody>
            </table>
          </MoveContext.Provider>,
        );

        expect(
          screen.getByText(
            "Consolidated into src/priority-shared.ts:4–12, together with src/priority-b.ts, and 1 other",
          ),
        ).toBeTruthy();
      });
    });

    describe("UnifiedMoveMarkers with fan-in", () => {
      it("renders ONE marker at the target line for a fan-in consolidation group", () => {
        const onCompare = vi.fn();
        const moveContext: MoveContextValue = {
          fileMoves: {
            sources: new Map(),
            targets: new Map([[4, [fanIn2A, fanIn2B]]]),
            sourceRangeLines: new Set(),
            targetRangeLines: new Set([4, 5]),
            all: [fanIn2A, fanIn2B],
            frames: NO_FRAMES,
            paths: { source: null, target: null },
          },
          onCompare,
          base: "b1",
          head: "h1",
          allMoves: [fanIn2A, fanIn2B],
        };

        const line: DiffLine = {
          type: "add",
          oldNumber: null,
          newNumber: 4,
          text: "added consolidated line",
        };

        render(
          <MoveContext.Provider value={moveContext}>
            <table>
              <tbody>
                <UnifiedMoveMarkers line={line} columns={3} />
              </tbody>
            </table>
          </MoveContext.Provider>,
        );

        // Exactly 1 marker row at target line 4 despite 2 source moves converging
        expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
        expect(
          screen.getByText("Consolidated from src/priority-a.ts:3–11, src/priority-b.ts:7–15"),
        ).toBeTruthy();
      });
    });

    describe("review status chip", () => {
      it("displays consolidated label in accessible title and chip text", () => {
        const coverage: MoveCoverageInfo = {
          source: {
            path: "src/priority-a.ts",
            canonicalPath: "src/priority-a.ts",
            oldPath: null,
            isFileReviewed: false,
            coveredLines: new Set([3, 4, 5, 6, 7, 8, 9, 10, 11]),
            totalLines: 9,
            coveredCount: 9,
          },
          target: {
            path: "src/priority-shared.ts",
            canonicalPath: "src/priority-shared.ts",
            oldPath: null,
            isFileReviewed: false,
            coveredLines: new Set([4, 5, 6, 7, 8, 9, 10, 11, 12]),
            totalLines: 9,
            coveredCount: 9,
          },
          totalLines: 27,
          totalCovered: 27,
          state: "checked",
        };

        const moveContext: MoveContextValue = {
          fileMoves: {
            sources: new Map(),
            targets: new Map([[4, [fanIn2A, fanIn2B]]]),
            sourceRangeLines: new Set(),
            targetRangeLines: new Set([4, 5]),
            all: [fanIn2A, fanIn2B],
            frames: NO_FRAMES,
            paths: { source: null, target: null },
          },
          onCompare: vi.fn(),
          base: "b1",
          head: "h1",
          coverageFor: () => coverage,
          allMoves: [fanIn2A, fanIn2B],
        };

        render(
          <MoveContext.Provider value={moveContext}>
            <table>
              <tbody>
                <MoveMarkerRow
                  move={fanIn2A}
                  groupMoves={[fanIn2A, fanIn2B]}
                  role="target"
                  columns={3}
                  onCompare={vi.fn()}
                />
              </tbody>
            </table>
          </MoveContext.Provider>,
        );

        const chip = screen.getByRole("status");
        expect(chip).toBeTruthy();
        expect(chip.getAttribute("aria-label")).toBe(
          "27 of 27 consolidated lines reviewed across all endpoints",
        );
        expect(screen.getByText("Reviewed")).toBeTruthy();
      });
    });
  });

  it("stops event propagation on controls so marker clicks do not interfere with line drag selection", () => {
    const rowMouseDown = vi.fn();
    const onCompare = vi.fn();

    render(
      <table>
        <tbody>
          <tr onMouseDown={rowMouseDown}>
            <td>
              <MoveMarkerRow move={sourceMove} role="source" columns={3} onCompare={onCompare} />
            </td>
          </tr>
        </tbody>
      </table>,
    );

    const compareBtn = screen.getByRole("button", { name: /compare/i });
    fireEvent.mouseDown(compareBtn);
    expect(rowMouseDown).not.toHaveBeenCalled();
  });

  describe("reviewed-state indicator chip", () => {
    it("renders 'Reviewed' when both sides are fully covered", () => {
      const cov = makeCoverage(6, 6, 6, 6);
      renderWithCoverage(sourceMove, "source", cov);

      const chip = document.querySelector("[data-move-review-chip]");
      expect(chip).toBeTruthy();
      expect(chip?.querySelector("[data-move-review-chip-text]")?.textContent).toBe("Reviewed");
      expect(chip?.getAttribute("title")).toBe(
        "6 of 6 moved lines reviewed here, 6 of 6 at the destination",
      );
      expect(chip?.querySelector("svg")).toBeTruthy();
    });

    it("renders 'Other side reviewed' when other side is fully covered and this side is not", () => {
      const cov = makeCoverage(0, 6, 6, 6);
      renderWithCoverage(sourceMove, "source", cov);

      const chip = document.querySelector("[data-move-review-chip]");
      expect(chip).toBeTruthy();
      expect(chip?.querySelector("[data-move-review-chip-text]")?.textContent).toBe(
        "Other side reviewed",
      );
      expect(chip?.getAttribute("title")).toBe(
        "0 of 6 moved lines reviewed here, 6 of 6 at the destination",
      );
      expect(chip?.querySelector("svg")).toBeTruthy();
    });

    it("renders 'This side reviewed' when this side is fully covered and other side is not", () => {
      const cov = makeCoverage(6, 6, 0, 6);
      renderWithCoverage(sourceMove, "source", cov);

      const chip = document.querySelector("[data-move-review-chip]");
      expect(chip).toBeTruthy();
      expect(chip?.querySelector("[data-move-review-chip-text]")?.textContent).toBe(
        "This side reviewed",
      );
      expect(chip?.getAttribute("title")).toBe(
        "6 of 6 moved lines reviewed here, 0 of 6 at the destination",
      );
      expect(chip?.querySelector("svg")).toBeTruthy();
    });

    it("renders 'Partly reviewed' when some coverage exists but neither side is complete", () => {
      const cov = makeCoverage(3, 6, 2, 6);
      renderWithCoverage(sourceMove, "source", cov);

      const chip = document.querySelector("[data-move-review-chip]");
      expect(chip).toBeTruthy();
      expect(chip?.querySelector("[data-move-review-chip-text]")?.textContent).toBe(
        "Partly reviewed",
      );
      expect(chip?.getAttribute("title")).toBe(
        "3 of 6 moved lines reviewed here, 2 of 6 at the destination",
      );
      expect(chip?.querySelector("svg")).toBeTruthy();
    });

    it("renders no chip when there is no coverage at all", () => {
      const cov = makeCoverage(0, 6, 0, 6);
      renderWithCoverage(sourceMove, "source", cov);

      const chip = document.querySelector("[data-move-review-chip]");
      expect(chip).toBeNull();
    });

    it("renders correct labels and counts from target role perspective", () => {
      const cov = makeCoverage(2, 6, 6, 6);
      renderWithCoverage(targetMove, "target", cov);

      const chip = document.querySelector("[data-move-review-chip]");
      expect(chip).toBeTruthy();
      expect(chip?.querySelector("[data-move-review-chip-text]")?.textContent).toBe(
        "This side reviewed",
      );
      expect(chip?.getAttribute("title")).toBe(
        "6 of 6 moved lines reviewed here, 2 of 6 at the source",
      );
    });

    it("stops mouse event propagation on the chip to not interfere with line drag selection", () => {
      const rowMouseDown = vi.fn();
      const cov = makeCoverage(6, 6, 6, 6);
      const moveContext: MoveContextValue = {
        fileMoves: {
          sources: new Map(),
          targets: new Map(),
          sourceRangeLines: new Set(),
          targetRangeLines: new Set(),
          all: [sourceMove],
          frames: NO_FRAMES,
          paths: { source: null, target: null },
        },
        onCompare: vi.fn(),
        base: "base1",
        head: "head1",
        coverageFor: () => cov,
      };

      render(
        <MoveContext.Provider value={moveContext}>
          <table>
            <tbody>
              <tr onMouseDown={rowMouseDown}>
                <td>
                  <MoveMarkerRow
                    move={sourceMove}
                    role="source"
                    columns={4}
                    onCompare={moveContext.onCompare}
                  />
                </td>
              </tr>
            </tbody>
          </table>
        </MoveContext.Provider>,
      );

      const chip = document.querySelector("[data-move-review-chip]")!;
      expect(chip).toBeTruthy();
      fireEvent.mouseDown(chip);
      expect(rowMouseDown).not.toHaveBeenCalled();
    });
  });
});

// Every move in these fixtures starts at line 4 on its side.
const renderSplit = (
  sources: CodeMove[],
  targets: CodeMove[],
  left: DiffLine | null,
  right: DiffLine | null,
  rightColumns = 2,
) => {
  const moveContext: MoveContextValue = {
    fileMoves: {
      sources: new Map(sources.length > 0 ? [[4, sources]] : []),
      targets: new Map(targets.length > 0 ? [[4, targets]] : []),
      sourceRangeLines: new Set(),
      targetRangeLines: new Set(),
      all: [...sources, ...targets],
      frames: NO_FRAMES,
      paths: { source: null, target: null },
    },
    onCompare: vi.fn(),
    base: "b1",
    head: "h1",
  };
  return render(
    <MoveContext.Provider value={moveContext}>
      <table>
        <tbody>
          <SplitMoveMarkers
            left={left}
            right={right}
            leftColumns={2}
            rightColumns={rightColumns}
            laneK={0}
          />
        </tbody>
      </table>
    </MoveContext.Provider>,
  );
};

/** A marker row's two halves, without the move lane's cell between them. */
const cellsOf = (row: Element): HTMLTableCellElement[] =>
  Array.from(row.querySelectorAll<HTMLTableCellElement>(":scope > td:not([data-move-lane])"));

describe("SplitMoveMarkers", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // Unrelated moves: one leaves old line 4, another lands on new line 4.
  const leaving: CodeMove = {
    id: "m-leaving",
    kind: "exact",
    source: { path: "src/file.ts", startLine: 4, endLine: 6 },
    target: { path: "src/elsewhere.ts", startLine: 1, endLine: 3 },
  };
  const leavingToo: CodeMove = {
    id: "m-leaving-too",
    kind: "edited",
    source: { path: "src/file.ts", startLine: 4, endLine: 5 },
    target: { path: "src/third.ts", startLine: 8, endLine: 9 },
  };
  const arriving: CodeMove = {
    id: "m-arriving",
    kind: "edited",
    source: { path: "src/origin.ts", startLine: 20, endLine: 22 },
    target: { path: "src/file.ts", startLine: 4, endLine: 6 },
  };

  const delLine: DiffLine = {
    type: "del",
    oldNumber: 4,
    newNumber: null,
    text: "removed",
  };
  const addLine: DiffLine = {
    type: "add",
    oldNumber: null,
    newNumber: 4,
    text: "added",
  };

  it("puts a source marker in the left half only", () => {
    renderSplit([leaving], [], delLine, null);
    const rows = document.querySelectorAll("tr[data-move-marker-row]");
    expect(rows.length).toBe(1);
    const [leftCell, rightCell] = cellsOf(rows[0]!);
    expect(leftCell!.colSpan).toBe(2);
    expect(leftCell!.dataset.moveId).toBe("m-leaving");
    expect(leftCell!.dataset.moveRole).toBe("source");
    expect(leftCell!.textContent).toContain("Moved to src/elsewhere.ts:1–3");
    expect(rightCell!.colSpan).toBe(2);
    expect(rightCell!.dataset.moveId).toBeUndefined();
    expect(rightCell!.textContent).toBe("");
    // No right-side line on this row: the empty half matches the placeholder below.
    expect(rightCell!.getAttribute("data-move-empty")).toBe("bare");
  });

  it("puts a target marker in the right half only, spanning the blame column when open", () => {
    renderSplit([], [arriving], null, addLine, 3);
    const rows = document.querySelectorAll("tr[data-move-marker-row]");
    expect(rows.length).toBe(1);
    const [leftCell, rightCell] = cellsOf(rows[0]!);
    expect(leftCell!.colSpan).toBe(2);
    expect(leftCell!.textContent).toBe("");
    expect(leftCell!.getAttribute("data-move-empty")).toBe("bare");
    expect(rightCell!.colSpan).toBe(3);
    expect(rightCell!.dataset.moveId).toBe("m-arriving");
    expect(rightCell!.dataset.moveRole).toBe("target");
    expect(rightCell!.textContent).toContain("Moved from src/origin.ts:20–22");
  });

  it("shares one row between an unrelated source and target starting on the same split row", () => {
    renderSplit([leaving], [arriving], delLine, addLine);
    const rows = document.querySelectorAll("tr[data-move-marker-row]");
    expect(rows.length).toBe(1);
    const [leftCell, rightCell] = cellsOf(rows[0]!);
    expect(leftCell!.dataset.moveId).toBe("m-leaving");
    expect(rightCell!.dataset.moveId).toBe("m-arriving");
    // The move lane keeps its own cell between the halves.
    expect(leftCell!.nextElementSibling!.hasAttribute("data-move-lane")).toBe(true);
    expect(leftCell!.nextElementSibling!.nextElementSibling).toBe(rightCell);
  });

  it("falls back to stacking if one side ever has two markers on a line, rather than dropping one", () => {
    // The detector doesn't emit two ungrouped moves sharing a start line; this
    // guards the fallback, not a real-world layout.
    renderSplit([leaving, leavingToo], [arriving], delLine, addLine);
    const rows = document.querySelectorAll("tr[data-move-marker-row]");
    expect(rows.length).toBe(2);
    const [firstLeft, firstRight] = cellsOf(rows[0]!);
    expect(firstLeft!.dataset.moveId).toBe("m-leaving");
    expect(firstRight!.dataset.moveId).toBe("m-arriving");
    const [secondLeft, secondRight] = cellsOf(rows[1]!);
    expect(secondLeft!.dataset.moveId).toBe("m-leaving-too");
    expect(secondRight!.dataset.moveId).toBeUndefined();
    expect(secondRight!.colSpan).toBe(2);
    // The right side does have a line here, so its empty half stays plain.
    expect(secondRight!.getAttribute("data-move-empty")).not.toBe("bare");
  });
});

describe("MoveIndexStatusBanner", () => {
  it("shows a failure instead of loading when both states are present", () => {
    render(<MoveIndexStatusBanner isLoading={true} isError={true} />);
    expect(screen.getByRole("status").textContent).toContain("Moved code detection unavailable");
  });

  it("renders loading status when indexing is pending", () => {
    render(<MoveIndexStatusBanner isLoading={true} isError={false} />);
    expect(screen.getByRole("status").textContent).toContain("Checking for moved code…");
  });

  it("renders error status when indexing failed", () => {
    render(<MoveIndexStatusBanner isLoading={false} isError={true} />);
    expect(screen.getByRole("status").textContent).toContain("Moved code detection unavailable");
  });

  it("renders error status with detailed message and allows retry", () => {
    const onRetry = vi.fn();
    render(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={true}
        errorMessage="worker thread initialization failed"
        onRetry={onRetry}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toContain(
      "Moved code detection unavailable: worker thread initialization failed",
    );
    const retryBtn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders nothing when limited is false regardless of skippedFiles / skippedPaths", () => {
    const { container: c1 } = render(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        limited={false}
        skippedFiles={5}
        skippedPaths={["src/a.ts", "src/b.ts"]}
      />,
    );
    expect(c1.firstChild).toBeNull();

    const { container: c2 } = render(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        limited={false}
        skippedFiles={0}
        skippedPaths={[]}
      />,
    );
    expect(c2.firstChild).toBeNull();
  });

  it("renders in-progress copy when complete is false, not the limited copy", () => {
    // 1. complete: false with limited: false
    const { rerender } = render(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        complete={false}
        limited={false}
        skippedFiles={0}
        skippedPaths={[]}
      />,
    );
    const status1 = screen.getByRole("status");
    expect(status1.getAttribute("data-move-status")).toBe("loading");
    expect(status1.textContent).toContain("Move analysis is still running…");
    expect(status1.textContent).not.toContain("Move analysis stopped early");

    // 2. complete: false even when limited is true: MUST render in-progress copy, NOT limited copy
    rerender(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        complete={false}
        limited={true}
        skippedFiles={3}
        skippedPaths={["src/a.ts", "src/b.ts", "src/c.ts"]}
      />,
    );
    const status2 = screen.getByRole("status");
    expect(status2.getAttribute("data-move-status")).toBe("loading");
    expect(status2.textContent).toContain("Move analysis is still running…");
    expect(status2.textContent).not.toContain("Move analysis stopped early");

    // 3. complete: true and limited: true: now renders limited copy
    rerender(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        complete={true}
        limited={true}
        skippedFiles={3}
        skippedPaths={["src/a.ts", "src/b.ts", "src/c.ts"]}
      />,
    );
    const status3 = screen.getByRole("status");
    expect(status3.getAttribute("data-move-status")).toBe("limited");
    expect(status3.textContent).toContain("Move analysis stopped early");
    expect(status3.textContent).not.toContain("Move analysis is still running…");
  });

  it("renders with one named path using singular phrasing", () => {
    render(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        limited={true}
        skippedFiles={1}
        skippedPaths={["src/generated/schema.ts"]}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe(
      "Move analysis stopped early — src/generated/schema.ts wasn't scanned, so moves involving it may be missing.",
    );
  });

  it("renders with two named paths", () => {
    render(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        limited={true}
        skippedFiles={2}
        skippedPaths={["src/a.ts", "src/b.ts"]}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe(
      "Move analysis stopped early — src/a.ts and src/b.ts weren't scanned, so moves involving them may be missing.",
    );
  });

  it("renders with three named paths using plural phrasing", () => {
    render(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        limited={true}
        skippedFiles={3}
        skippedPaths={["src/a.ts", "src/b.ts", "src/c.ts"]}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe(
      "Move analysis stopped early — src/a.ts, src/b.ts, and src/c.ts weren't scanned, so moves involving them may be missing.",
    );
  });

  it("renders with a truncated list plus 'and N more' using the true total", () => {
    render(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        limited={true}
        skippedFiles={12}
        skippedPaths={["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe(
      "Move analysis stopped early — src/a.ts, src/b.ts, and 10 more weren't scanned, so moves involving them may be missing.",
    );
  });

  it("renders no-file wording when limited is true with empty skippedPaths", () => {
    render(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={false}
        limited={true}
        skippedFiles={0}
        skippedPaths={[]}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Move analysis stopped early, so some moves may be missing.");
  });
});

describe("useMoveFrameAttrs", () => {
  const first: DiffLine = { type: "del", oldNumber: 10, newNumber: null, text: "a" };
  const unframed: DiffLine = { type: "del", oldNumber: 99, newNumber: null, text: "b" };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MoveContext.Provider
      value={{
        fileMoves: {
          sources: new Map(),
          targets: new Map(),
          sourceRangeLines: new Set(),
          targetRangeLines: new Set(),
          all: [],
          frames: {
            source: new Map([[first, { key: "m1", top: true, bottom: false }]]),
            target: new Map(),
          },
          paths: { source: null, target: null },
        },
        onCompare: vi.fn(),
        base: "b",
        head: "h",
      }}
    >
      {children}
    </MoveContext.Provider>
  );

  it('gives a moved block\'s first row data-move-frame="top" and its key', () => {
    const { result } = renderHook(() => useMoveFrameAttrs(first), { wrapper });
    expect(result.current).toEqual({ "data-move-key": "m1", "data-move-frame": "top" });
  });

  it("gives an unframed row, or no move context, no attributes", () => {
    expect(renderHook(() => useMoveFrameAttrs(unframed), { wrapper }).result.current).toEqual({});
    expect(renderHook(() => useMoveFrameAttrs(first)).result.current).toEqual({});
  });
});

describe("useMoveHoverPairing", () => {
  it("marks every element sharing the hovered key, and clears on leave", () => {
    const Harness = () => {
      const ref = useRef<HTMLDivElement>(null);
      useMoveHoverPairing(ref);
      return (
        <div ref={ref}>
          <span data-testid="a" data-move-key="k" />
          <span data-testid="b" data-move-key="k" />
          <span data-testid="c" data-move-key="other" />
        </div>
      );
    };
    render(<Harness />);
    fireEvent.pointerOver(screen.getByTestId("a"));
    expect(isMoveHovered(screen.getByTestId("a"))).toBe(true);
    expect(isMoveHovered(screen.getByTestId("b"))).toBe(true);
    expect(isMoveHovered(screen.getByTestId("c"))).toBe(false);
    fireEvent.pointerOut(screen.getByTestId("a"));
    expect(isMoveHovered(screen.getByTestId("b"))).toBe(false);
  });

  it("lights an element that mounts later with the hovered key (the virtualizer bringing in the other end)", () => {
    const Harness = ({ showB }: { showB: boolean }) => {
      const ref = useRef<HTMLDivElement>(null);
      useMoveHoverPairing(ref);
      return (
        <div ref={ref}>
          <span data-testid="a" data-move-key="k" />
          {showB && <span data-testid="b" data-move-key="k" />}
          {showB && <span data-testid="c" data-move-key="other" />}
        </div>
      );
    };
    const { rerender } = render(<Harness showB={false} />);
    fireEvent.pointerOver(screen.getByTestId("a"));
    rerender(<Harness showB />);
    expect(isMoveHovered(screen.getByTestId("b"))).toBe(true);
    expect(isMoveHovered(screen.getByTestId("c"))).toBe(false);
  });

  it("lights only the hovered pane's elements, not another pane showing the same move", () => {
    const Pane = ({ id }: { id: string }) => {
      const ref = useRef<HTMLDivElement>(null);
      useMoveHoverPairing(ref);
      return (
        <div ref={ref}>
          <span data-testid={`${id}-a`} data-move-key="k" />
          <span data-testid={`${id}-b`} data-move-key="k" />
        </div>
      );
    };
    render(
      <>
        <Pane id="one" />
        <Pane id="two" />
      </>,
    );
    fireEvent.pointerOver(screen.getByTestId("one-a"));
    expect(isMoveHovered(screen.getByTestId("one-b"))).toBe(true);
    expect(isMoveHovered(screen.getByTestId("two-a"))).toBe(false);
    expect(isMoveHovered(screen.getByTestId("two-b"))).toBe(false);
  });

  it("clears a pane's hover when the pointer goes straight to the same move in another pane", () => {
    const Pane = ({ id }: { id: string }) => {
      const ref = useRef<HTMLDivElement>(null);
      useMoveHoverPairing(ref);
      return (
        <div ref={ref}>
          <span data-testid={`${id}-a`} data-move-key="k" />
          <span data-testid={`${id}-b`} data-move-key="k" />
        </div>
      );
    };
    render(
      <>
        <Pane id="one" />
        <Pane id="two" />
      </>,
    );
    fireEvent.pointerOver(screen.getByTestId("one-a"));
    fireEvent.pointerOut(screen.getByTestId("one-a"), {
      relatedTarget: screen.getByTestId("two-a"),
    });
    fireEvent.pointerOver(screen.getByTestId("two-a"));
    expect(isMoveHovered(screen.getByTestId("one-b"))).toBe(false);
    expect(isMoveHovered(screen.getByTestId("two-b"))).toBe(true);
  });

  it("keeps a keyed element inside a lit one unlit unless it shares the key", () => {
    // A keyed cell's lit state must not reach a differently keyed element inside it.
    const css = readFileSync(join(dirname(__filename), "../styles/diff-canvas.css"), "utf8");
    const reset = css.match(/^\[data-move-key\] \{\s*--move-hover: 0;\s*\}/m)?.[0];
    expect(reset).toBeDefined();
    const style = document.createElement("style");
    style.textContent = reset!;
    document.head.append(style);
    try {
      const Harness = () => {
        const ref = useRef<HTMLDivElement>(null);
        useMoveHoverPairing(ref);
        return (
          <div ref={ref}>
            <span data-testid="outer" data-move-key="k">
              <span data-testid="inner" data-move-key="other" />
            </span>
          </div>
        );
      };
      render(<Harness />);
      fireEvent.pointerOver(screen.getByTestId("outer"));
      expect(isMoveHovered(screen.getByTestId("outer"))).toBe(true);
      expect(isMoveHovered(screen.getByTestId("inner"))).toBe(false);
    } finally {
      style.remove();
    }
  });

  it("clears a hover whose cell unmounted without a pointerout, on the next pointerover", () => {
    const Harness = ({ showA }: { showA: boolean }) => {
      const ref = useRef<HTMLDivElement>(null);
      useMoveHoverPairing(ref);
      return (
        <div ref={ref}>
          {showA && <span data-testid="a" data-move-key="k" />}
          <span data-testid="b" data-move-key="k" />
          <span data-testid="c" data-move-key="other" />
          <span data-testid="plain" />
        </div>
      );
    };
    const { rerender } = render(<Harness showA />);
    fireEvent.pointerOver(screen.getByTestId("a"));
    expect(isMoveHovered(screen.getByTestId("b"))).toBe(true);
    // The hovered cell goes away (re-render, view toggle): no pointerout ever fires for it.
    rerender(<Harness showA={false} />);
    fireEvent.pointerOver(screen.getByTestId("plain"));
    expect(isMoveHovered(screen.getByTestId("b"))).toBe(false);
    // …and the root stops dimming the other moves' arrows.
    expect(screen.getByTestId("b").closest("[data-move-hovering]")).toBeNull();

    // Moving straight onto another move's cell also drops the stale mark.
    rerender(<Harness showA />);
    fireEvent.pointerOver(screen.getByTestId("a"));
    rerender(<Harness showA={false} />);
    fireEvent.pointerOver(screen.getByTestId("c"));
    expect(isMoveHovered(screen.getByTestId("b"))).toBe(false);
    expect(isMoveHovered(screen.getByTestId("c"))).toBe(true);
  });

  it("clears the marks when the hook unmounts", () => {
    const Inner = ({ root }: { root: RefObject<HTMLDivElement | null> }) => {
      useMoveHoverPairing(root);
      return null;
    };
    const Harness = ({ pairing }: { pairing: boolean }) => {
      const ref = useRef<HTMLDivElement>(null);
      return (
        <div ref={ref}>
          <span data-testid="a" data-move-key="k" />
          <span data-testid="b" data-move-key="k" />
          {pairing && <Inner root={ref} />}
        </div>
      );
    };
    const { rerender } = render(<Harness pairing />);
    fireEvent.pointerOver(screen.getByTestId("a"));
    expect(isMoveHovered(screen.getByTestId("b"))).toBe(true);
    rerender(<Harness pairing={false} />);
    expect(screen.getByTestId("a").closest("[data-move-hovering]")).toBeNull();
    expect(isMoveHovered(screen.getByTestId("a"))).toBe(false);
    expect(isMoveHovered(screen.getByTestId("b"))).toBe(false);
    // The pane's rule goes with it: nothing is left in the document.
    expect(document.querySelector("[data-move-hover-rule]")).toBeNull();
  });
});
