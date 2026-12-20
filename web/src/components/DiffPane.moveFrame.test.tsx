import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  CodeMove,
  DiffFile,
  MarksPayload,
  MovesResponse,
  SessionPayload,
} from "@purr/api-types";
import {
  diffKey,
  marksKey,
  marksPrefix,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { DiffPane } from "./DiffPane.tsx";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";

const testMarksKey = (scope: string) => marksKey(fixtureRef, "unbound", scope, "shown");
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeSession,
  resetUi,
  diffAt,
} from "../test/fixtures.tsx";

const cellAt = (side: "LEFT" | "RIGHT", n: number, kind: "num" | "code"): Element => {
  const num = document.querySelector(`td.num[data-line-key="${side}:${n}"]`);
  if (kind === "num") return num!;
  // Split view's code cell follows its number cell; unified's code cell ends the row.
  const row = num!.closest("tr")!;
  const cells = [...row.querySelectorAll(`td.code[data-side="${side}"]`)];
  return (cells.length > 0 ? cells[0] : row.querySelector("td.code"))!;
};
const frameOf = (el: Element): string | null => el.getAttribute("data-move-frame");

describe("DiffPane moved-block frame", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: false, booted: true });
    resetDismissStackForTests();
  });
  afterEach(() => {
    cleanup();
    resetDismissStackForTests();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  const line = (
    type: "del" | "add" | "context",
    o: number | null,
    n: number | null,
    text: string,
  ) => ({ type, oldNumber: o, newNumber: n, text }) as const;
  const diffFile: DiffFile = {
    oldPath: "src/widget.ts",
    oldBlob: null,
    newBlob: null,
    path: "src/widget.ts",
    displayPath: "src/widget.ts",
    status: "modified",
    binary: false,
    additions: 4,
    deletions: 3,
    hunks: [
      {
        header: "@@ -9,5 +9,2 @@",
        oldStart: 9,
        newStart: 9,
        lines: [
          line("context", 9, 9, "before();"),
          line("del", 10, null, "function moved() {"),
          line("del", 11, null, "  return 1;"),
          line("del", 12, null, "}"),
          line("context", 13, 10, "after();"),
        ],
      },
      {
        header: "@@ -39,2 +38,6 @@",
        oldStart: 39,
        newStart: 38,
        lines: [
          line("context", 39, 38, "tail();"),
          line("add", null, 39, "// unmoved addition"),
          line("add", null, 40, "function moved() {"),
          line("add", null, 41, "  return 1;"),
          line("add", null, 42, "}"),
        ],
      },
    ],
  };
  const sameFileMove: CodeMove = {
    id: "m-frame",
    kind: "exact",
    source: { path: "src/widget.ts", startLine: 10, endLine: 12 },
    target: { path: "src/widget.ts", startLine: 40, endLine: 42 },
  };

  const renderDiffPaneWithMoves = (
    moves: CodeMove[] | MovesResponse = [sameFileMove],
    view: "unified" | "split" = "unified",
    customSession?: SessionPayload,
    initialMarks?: MarksPayload,
  ): QueryClient & { rerender: (ui: ReactElement) => void } => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: false, booted: true, view });
    const session = customSession ?? makeSession();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });

    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);

    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);

    if (initialMarks) {
      client.setQueryData(testMarksKey("head"), initialMarks);
      client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, initialMarks);
      queryClient.setQueryData(testMarksKey("head"), initialMarks);
      queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, initialMarks);
    }

    const movesPayload: MovesResponse = Array.isArray(moves)
      ? {
          base: session.base,
          head: session.head,
          moves,
          limited: false,
          complete: true,
          skippedFiles: 0,
          skippedPaths: [],
        }
      : moves;
    client.setQueryData(movesKey(fixtureRef, "unbound", "head"), movesPayload);
    client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
      moves: [],
      pending: false,
      incomplete: false,
    });
    client.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", "src/widget.ts", 3, false),
      diffAt(client, "head", {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const result = render(<DiffPane />, { wrapper });
    return Object.assign(client, { rerender: result.rerender });
  };

  it("split view frames both ends of a same-file move", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    for (const kind of ["num", "code"] as const) {
      expect(frameOf(cellAt("LEFT", 10, kind))).toBe("top");
      expect(frameOf(cellAt("LEFT", 11, kind))).toBe("mid");
      expect(frameOf(cellAt("LEFT", 12, kind))).toBe("bottom");
      expect(frameOf(cellAt("RIGHT", 40, kind))).toBe("top");
      expect(frameOf(cellAt("RIGHT", 42, kind))).toBe("bottom");
    }
    expect(cellAt("RIGHT", 39, "num").hasAttribute("data-move-key")).toBe(false);
    expect(cellAt("RIGHT", 39, "code").hasAttribute("data-move-key")).toBe(false);
    expect(cellAt("LEFT", 10, "num").getAttribute("data-move-key")).toBe("m-frame");
    expect(cellAt("RIGHT", 40, "num").getAttribute("data-move-key")).toBe("m-frame");
  });

  it("unified view frames both ends", () => {
    renderDiffPaneWithMoves([sameFileMove], "unified");
    expect(frameOf(cellAt("LEFT", 10, "num"))).toBe("top");
    expect(frameOf(cellAt("LEFT", 10, "code"))).toBe("top");
    expect(frameOf(cellAt("LEFT", 12, "code"))).toBe("bottom");
    expect(frameOf(cellAt("RIGHT", 40, "code"))).toBe("top");
    expect(frameOf(cellAt("RIGHT", 42, "num"))).toBe("bottom");
    expect(cellAt("RIGHT", 39, "code").hasAttribute("data-move-key")).toBe(false);
  });

  it("unified view puts the frame on both gutter cells of a moved row", () => {
    renderDiffPaneWithMoves([sameFileMove], "unified");
    for (const [n, edge] of [
      [10, "top"],
      [11, "mid"],
      [12, "bottom"],
    ] as const) {
      const cells = [...cellAt("LEFT", n, "num").closest("tr")!.querySelectorAll("td.num")];
      expect(cells).toHaveLength(2);
      for (const cell of cells) {
        expect(cell.getAttribute("data-move-key")).toBe("m-frame");
        expect(cell.getAttribute("data-move-frame")).toBe(edge);
      }
    }
    // Hovering the second (otherwise empty) gutter cell pairs the ends too.
    const second = cellAt("LEFT", 10, "num").closest("tr")!.querySelectorAll("td.num")[1]!;
    fireEvent.pointerOver(second);
    expect(cellAt("RIGHT", 40, "code").hasAttribute("data-move-hover")).toBe(true);
  });

  it("composes the frame with row bands in CSS instead of being overridden by them", () => {
    // jsdom computes no cascade, so pin the source: each band rule publishes --row-band and the
    // code-cell frame rules include it.
    const css = readFileSync(resolve(process.cwd(), "web/src/styles/diff-canvas.css"), "utf8");
    expect(css.match(/--row-band: inset/g)?.length).toBe(5);
    expect(css.match(/var\(--row-band, 0 0 transparent\)/g)?.length).toBe(4);
    expect(css).not.toMatch(/!important[^;]*move-frame/);
  });

  it("hovering one end marks both ends with data-move-hover", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    const source = cellAt("LEFT", 10, "code");
    const target = cellAt("RIGHT", 40, "code");
    fireEvent.pointerOver(source);
    expect(source.hasAttribute("data-move-hover")).toBe(true);
    expect(target.hasAttribute("data-move-hover")).toBe(true);
    fireEvent.pointerOut(source);
    expect(source.hasAttribute("data-move-hover")).toBe(false);
    expect(target.hasAttribute("data-move-hover")).toBe(false);
  });

  it("existing move tint classes are unchanged", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    expect(cellAt("LEFT", 10, "code").className).toContain("moved-code-source-line");
    expect(cellAt("RIGHT", 40, "code").className).toContain("moved-code-target-line");
    expect(cellAt("LEFT", 10, "code").className).not.toMatch(/frame|outline/);
  });
});
