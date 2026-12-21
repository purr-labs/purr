import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { CodeMove, DiffFile, DiffLine, MovesResponse } from "@purr/api-types";
import {
  diffKey,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { PLACEHOLDER_ATTRIBUTE } from "../lib/placeKeeper.ts";
import { useUi } from "../store.ts";
import {
  diffAt,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import {
  DiffPane,
  DiffRowsSlice,
  GUTTER_WIDTH,
  MOVE_LANE_WIDTH,
  SplitColgroup,
  SplitResizeHandle,
  UnifiedColgroup,
  openComposer,
  splitColumnLayout,
  splitTableColumns,
  splitGeometry,
} from "./DiffPane.tsx";

const colWidthsIn = (root: ParentNode): string[] =>
  [...root.querySelectorAll<HTMLElement>("colgroup > col")].map((col) => col.style.width);

describe("split geometry", () => {
  it.each([800, 1600])(
    "split geometry: fixed columns, the lane and both code columns sum to the table width (%ipx)",
    (width) => {
      for (const blameOpen of [false, true]) {
        const { fixed, left, right } = splitGeometry(width, 30, blameOpen);
        expect(MOVE_LANE_WIDTH).toBe(16);
        expect(fixed).toBe(GUTTER_WIDTH + (blameOpen ? 200 : 0));
        expect(2 * fixed + MOVE_LANE_WIDTH + left + right).toBe(width);
        expect(left / (left + right)).toBeCloseTo(0.3, 10);
      }
    },
  );

  it("split colgroup renders a 16px lane column after the left code column", () => {
    const { container } = render(
      <table>
        <SplitColgroup ratio={50} tableWidthPx={1000} blameOpen={false} />
      </table>,
    );
    // 1000 - 2 × 56 - 16 = 872 of code, 436 a side.
    expect(colWidthsIn(container)).toEqual(["56px", "436px", "16px", "56px", "436px"]);
    expect(splitColumnLayout(false)).toEqual({
      left: ["gutter", "code"],
      lane: true,
      right: ["gutter", "code"],
    });
    expect(splitTableColumns(splitColumnLayout(true))).toEqual([
      "blame",
      "gutter",
      "code",
      "lane",
      "blame",
      "gutter",
      "code",
    ]);
    expect(splitTableColumns(splitColumnLayout(true, false))).not.toContain("lane");
  });
});

describe("split resize handle", () => {
  afterEach(cleanup);
  it.each([
    [true, true],
    [false, false],
  ])(
    "ends its strip at the lane's left edge when the lane is there (lane %s)",
    (moveLane, beside) => {
      render(
        <SplitResizeHandle
          ratio={50}
          moveLane={moveLane}
          onLiveRatio={() => {}}
          onChange={() => {}}
          onReset={() => {}}
        />,
      );
      // diff-canvas.css shifts a beside-lane handle's strip left of the boundary; the browser
      // test pins that it then overlaps no arrow.
      expect(screen.getByRole("separator").hasAttribute("data-beside-lane")).toBe(beside);
    },
  );
});

describe("unified colgroup", () => {
  it("unified colgroup renders a lane column for a two-sided file and none for a one-sided file", () => {
    const twoSided = render(
      <table>
        <UnifiedColgroup blameOpen={false} oneSided={null} moveLane />
      </table>,
    );
    const widths = colWidthsIn(twoSided.container);
    expect(widths.slice(0, 3)).toEqual(["56px", "56px", "16px"]);
    expect(widths).toHaveLength(4);
    // The code column takes what the gutters and the lane leave.
    expect(widths[3]).toContain(`${2 * GUTTER_WIDTH + MOVE_LANE_WIDTH}px`);
    cleanup();

    const oneSided = render(
      <table>
        <UnifiedColgroup blameOpen={false} oneSided="added" moveLane={false} />
      </table>,
    );
    const oneSidedWidths = colWidthsIn(oneSided.container);
    expect(oneSidedWidths).toHaveLength(2);
    expect(oneSidedWidths).not.toContain("16px");
    expect(oneSidedWidths[1]).toContain(`${GUTTER_WIDTH}px`);
  });
});

class InertObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/**
 * Moves arrive after the diff has painted (the move index is its own query). The
 * lane they draw in must already be there: a column appearing, or any width
 * changing, would move every row's wrap and shift the reader's place. jsdom lays
 * nothing out, so these pin the declared widths and estimates; the mounted rows'
 * measured geometry is pinned in a real browser (DiffPane.moveLane.browser.test.tsx).
 */
describe("moves arriving late", () => {
  const PATH = "src/widget.ts";
  const line = (
    type: DiffLine["type"],
    oldNumber: number | null,
    newNumber: number | null,
    text: string,
  ): DiffLine => ({ type, oldNumber, newNumber, text });

  // One long hunk: a moved block near the top, its target near the bottom and
  // enough context between them that the middle chunks start as placeholders.
  const lines: DiffLine[] = [
    line("del", 1, null, "function moved() {"),
    line("del", 2, null, "  return 1;"),
    line("del", 3, null, "}"),
    ...Array.from({ length: 400 }, (_, i) => line("context", 4 + i, 1 + i, `keep(${i});`)),
    line("add", null, 401, "function moved() {"),
    line("add", null, 402, "  return 1;"),
    line("add", null, 403, "}"),
  ];
  const file: DiffFile = {
    oldPath: PATH,
    oldBlob: null,
    newBlob: null,
    path: PATH,
    displayPath: PATH,
    status: "modified",
    binary: false,
    additions: 3,
    deletions: 3,
    hunks: [{ header: "@@ -1,403 +1,403 @@", oldStart: 1, newStart: 1, lines }],
  };
  const move: CodeMove = {
    id: "m-late",
    kind: "exact",
    source: { path: PATH, startLine: 1, endLine: 3 },
    target: { path: PATH, startLine: 401, endLine: 403 },
  };

  beforeEach(() => {
    resetDismissStackForTests();
    vi.stubGlobal("IntersectionObserver", InertObserver);
  });
  afterEach(() => {
    cleanup();
    resetDismissStackForTests();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  const movesPayload = (moves: CodeMove[]): MovesResponse => {
    const session = makeSession();
    return {
      base: session.base,
      head: session.head,
      moves,
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    };
  };

  /** Renders `diffFile` alone in a pane, its move index answering `moves`. */
  const renderFile = (
    view: "split" | "unified",
    diffFile: DiffFile,
    moves: CodeMove[],
    ui: { blameGutterOpen?: boolean } = {},
  ): QueryClient => {
    resetUi({ scope: "head", path: PATH, hideWhitespace: false, booted: true, view });
    useUi.setState({ blameGutterOpen: ui.blameGutterOpen ?? false });
    const session = makeSession();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    for (const c of [client, queryClient]) {
      c.setQueryData(sessionKey(fixtureRef), session);
      c.setQueryData(reviewKey(fixtureRef), emptyReview);
      c.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    }
    client.setQueryData(movesKey(fixtureRef, "unbound", "head"), movesPayload(moves));
    client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
      moves: [],
      pending: false,
      incomplete: false,
    });
    client.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", PATH, 3, false),
      diffAt(client, "head", {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );
    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });
    return client;
  };

  /** Every `<col>` width, and every placeholder chunk's estimated height. */
  const geometry = (): { cols: string[]; estimates: string[] } => ({
    cols: colWidthsIn(document.querySelector("table[data-path]")!),
    estimates: [
      ...document.querySelectorAll<HTMLElement>(`tbody > tr[${PLACEHOLDER_ATTRIBUTE}]`),
    ].map((row) => row.style.height),
  });

  it.each(["split", "unified"] as const)(
    "moves arriving late change no colgroup width and no placeholder chunk's estimate (%s)",
    async (view) => {
      const client = renderFile(view, file, []);

      const before = geometry();
      expect(before.estimates.length, "some chunks start as placeholders").toBeGreaterThan(0);
      expect(before.cols, "the lane is there before any move").toContain(`${MOVE_LANE_WIDTH}px`);
      expect(document.querySelector("[data-move-key]")).toBeNull();

      act(() => {
        client.setQueryData(movesKey(fixtureRef, "unbound", "head"), movesPayload([move]));
      });

      await waitFor(() =>
        expect(document.querySelector("[data-move-key]"), "the move arrived").not.toBeNull(),
      );
      expect(geometry()).toEqual(before);
    },
  );

  it.each([
    ["split", false],
    ["split", true],
    ["unified", false],
    ["unified", true],
  ] as const)(
    "every row spans exactly the colgroup's columns, spanning rows included (%s, blame %s)",
    (view, blameGutterOpen) => {
      renderFile(view, file, [move], { blameGutterOpen });
      act(() => openComposer("LEFT", 2, PATH));

      const table = document.querySelector("table[data-path]")!;
      // The kinds of row this pins: moved-block banners, the hunk header and an
      // open composer, beside ordinary line rows.
      expect(table.querySelector("tr[data-move-marker-row]")).not.toBeNull();
      expect(
        screen.getByText(/@@ -1,403 \+1,403 @@/).closest("tr"),
        "the hunk header",
      ).not.toBeNull();
      expect(table.querySelector("tr textarea"), "the composer is open").not.toBeNull();
      expectRowsSpanColgroup(table);
    },
  );

  // An added file: only one side, so no move can run within it.
  const added: DiffFile = {
    ...file,
    oldPath: null,
    status: "added",
    additions: 3,
    deletions: 0,
    hunks: [
      {
        header: "@@ -0,0 +1,3 @@",
        oldStart: 0,
        newStart: 1,
        lines: [
          line("add", null, 1, "const a = 1;"),
          line("add", null, 2, "const b = 2;"),
          line("add", null, 3, "const c = 3;"),
        ],
      },
    ],
  };

  it.each(["unified", "split"] as const)(
    "a one-sided file has no lane column and no lane cells (%s)",
    (view) => {
      renderFile(view, added, []);
      act(() => openComposer("RIGHT", 2, PATH));

      const table = document.querySelector("table[data-path]")!;
      expect(table.querySelector("tr textarea"), "the composer is open").not.toBeNull();
      expect(colWidthsIn(table)).not.toContain(`${MOVE_LANE_WIDTH}px`);
      expect(table.querySelector("td[data-move-lane]")).toBeNull();
      expectRowsSpanColgroup(table);
      // No element publishes a lane offset (the wrap carries it in two-sided files).
      expect(document.querySelector('[style*="--move-lane-x"]')).toBeNull();
    },
  );

  it.each(["split", "unified"] as const)(
    "an excerpt slice, which never draws moves, reserves no lane (%s)",
    (view) => {
      const session = makeSession();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(sessionKey(fixtureRef), session);
      client.setQueryData(reviewKey(fixtureRef), {
        ...emptyReview,
        threads: [makeThread({ id: "T", path: PATH, line: 2, side: "LEFT" })],
      });
      client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
      resetUi({ scope: "head", path: PATH, hideWhitespace: false, booted: true, view });
      render(
        <QueryClientProvider client={client}>
          <DiffRowsSlice
            file={file}
            revs={{ left: "base-sha", right: "head-sha" }}
            scope="head"
            focusSide="LEFT"
            focusLine={2}
            fromLine={1}
            toLine={8}
            view={view}
          />
        </QueryClientProvider>,
      );
      const table = document.querySelector("[data-diff-slice] table[data-path]")!;
      expect(
        table.querySelector("tr[data-left-key='LEFT:2']"),
        "the slice rendered",
      ).not.toBeNull();
      expect(table.querySelector("[data-thread-id]"), "the thread's row").not.toBeNull();
      expect(colWidthsIn(table)).not.toContain(`${MOVE_LANE_WIDTH}px`);
      expect(table.querySelector("td[data-move-lane]")).toBeNull();
      expectRowsSpanColgroup(table);
    },
  );

  it("a two-sided unified file publishes the lane's offset: both gutters", () => {
    renderFile("unified", file, []);
    const wrap = document.querySelector<HTMLElement>('[style*="--move-lane-x"]')!;
    expect(wrap.contains(document.querySelector("table[data-path]"))).toBe(true);
    expect(wrap.style.getPropertyValue("--move-lane-x")).toBe(`${2 * GUTTER_WIDTH}px`);
  });
});

/** Every row's cells span exactly the table's columns. */
const expectRowsSpanColgroup = (table: Element): void => {
  const columns = table.querySelectorAll("colgroup > col").length;
  for (const row of table.querySelectorAll<HTMLTableRowElement>("tbody > tr")) {
    const spanned = [...row.cells].reduce((sum, cell) => sum + cell.colSpan, 0);
    expect(spanned, row.outerHTML.slice(0, 160)).toBe(columns);
  }
};

/**
 * jsdom computes no cascade, so the lane's styling is pinned in the source:
 * the rule that tints a unified row's code cell tints its lane cell too, and
 * the lane sticks beside the frozen gutters in nowrap.
 */
describe("move lane CSS", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../styles/diff-canvas.css"),
    "utf8",
  );
  /** The declarations of the rule whose selector list includes `selector`. */
  const ruleFor = (selector: string): string | null => {
    for (const match of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      const selectors = (match[1] ?? "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split(",")
        .map((part) => part.trim());
      if (selectors.includes(selector)) return match[2] ?? "";
    }
    return null;
  };
  const UNIFIED = ":where(table.diff-table:not(.split))";

  it.each([
    ["tr.add td.code", `${UNIFIED} tr.add td[data-move-lane]`],
    ["tr.del td.code", `${UNIFIED} tr.del td[data-move-lane]`],
    [
      "table.diff-table tr.range-selected td.code",
      "table.diff-table:where(:not(.split)) tr.range-selected td[data-move-lane]",
    ],
    [
      "tr.symbol-fold-row:not(.range-selected) td.code",
      `${UNIFIED} tr.symbol-fold-row:not(.range-selected) td[data-move-lane]`,
    ],
    ["tr.draft-range td.code", `${UNIFIED} tr.draft-range td[data-move-lane]`],
  ])("a unified lane cell takes the code cell's tint: %s", (code, lane) => {
    const rule = ruleFor(code);
    expect(rule, code).toMatch(/background/);
    expect(ruleFor(lane), lane).toBe(rule);
  });

  it.each(["source", "target"])(
    "a moved %s line's lane takes the code cell's tint composited over the page colour, opaque",
    (end) => {
      const code = ruleFor(`tr.moved-code-${end}-line td.code`)!;
      expect(code).toMatch(/, transparent\)/);
      // The same mix, over var(--bg) instead of transparent (the browser test pins the result).
      expect(ruleFor(`${UNIFIED} tr.moved-code-${end}-line td[data-move-lane]`)).toBe(
        code.replace(", transparent)", ", var(--bg))"),
      );
    },
  );

  it("a reviewed row's lane drops its tint to the opaque page colour", () => {
    expect(ruleFor('tr.add:where([data-reviewed="true"]) td.code')).toMatch(/background: none/);
    for (const tone of ["add", "del"]) {
      expect(
        ruleFor(`${UNIFIED} tr.${tone}:where([data-reviewed="true"]) td[data-move-lane]`),
      ).toMatch(/background: var\(--bg\)/);
    }
  });

  it("every lane tint is unified-only: in split the lane is the divider and stays neutral", () => {
    const laneSelectors = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .filter((match) => /background/.test(match[2] ?? ""))
      .flatMap((match) =>
        (match[1] ?? "")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .split(",")
          .map((part) => part.trim()),
      )
      .filter((selector) => selector.includes("td[data-move-lane]"));
    expect(laneSelectors.length).toBeGreaterThan(0);
    for (const selector of laneSelectors) expect(selector).toMatch(/:not\(\.split\)/);
  });

  it("nowrap unified freezes the lane right after both gutters, opaque", () => {
    const sticky = ruleFor("table.diff-table.nowrap:not(.split) td[data-move-lane]");
    expect(sticky).toMatch(/position: sticky/);
    expect(sticky).toContain(`left: ${2 * GUTTER_WIDTH}px;`);
    // The gutters' own z-index, so the code slides under the lane as under them.
    expect(ruleFor('table.diff-table.nowrap:not(.split) td.num[data-side="RIGHT"]')).toContain(
      "z-index: 3",
    );
    expect(sticky).toContain("z-index: 3");
    expect(ruleFor(":where(table.diff-table.nowrap:not(.split)) td[data-move-lane]")).toMatch(
      /background: var\(--bg\)/,
    );
  });
});
