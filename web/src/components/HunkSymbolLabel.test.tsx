import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BlobOutline,
  DiffFile,
  DiffHunk,
  FileSymbolsPayload,
  OutlineSymbol,
} from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import { diffQuery, nextEpoch, sessionQuery } from "../queries.ts";
import { symbolsKey } from "../queries/keys.ts";
import { symbolsQuery } from "../queries/symbols.ts";
import {
  handleFormattingUpdated,
  handleMoveIndexUpdated,
  handleWhitespaceModeChanged,
} from "../lib/events.ts";
import { useUi } from "../store.ts";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { FileDiffBody, HunkHead, PaneWidthContext } from "./DiffPane.tsx";
import { FileSymbolsContext } from "./HunkSymbolLabel.tsx";
import { TEST_HOST } from "../test/hosts.ts";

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
  blob = "blob-1",
  language = "typescript",
): BlobOutline => ({
  blob,
  language,
  symbols,
});

const schedulerHunk: DiffHunk = {
  header: "export class ReviewScheduler {",
  oldStart: 27,
  newStart: 31,
  lines: [
    { type: "context", oldNumber: 27, newNumber: 30, text: "" },
    { type: "del", oldNumber: 28, newNumber: null, text: "  private pump() {}" },
    { type: "del", oldNumber: 32, newNumber: null, text: "  private nextRunnable() { return 0; }" },
    { type: "add", oldNumber: null, newNumber: 31, text: "  private nextRunnable() { return 1; }" },
  ],
};

const testHunk: DiffHunk = {
  header: 'describe("ReviewScheduler", () => {',
  oldStart: 20,
  newStart: 20,
  lines: [
    { type: "context", oldNumber: 20, newNumber: 20, text: "    await clock.runAll();" },
    {
      type: "add",
      oldNumber: null,
      newNumber: 24,
      text: '  describe("when the job is aborted", () => {',
    },
    { type: "add", oldNumber: null, newNumber: 25, text: '    it("gives up at once", () => {});' },
    { type: "add", oldNumber: null, newNumber: 26, text: "  });" },
  ],
};

describe("HunkHead symbol labels and narrow-pane folding (§1.4)", () => {
  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    resetUi({ pr: fixtureRef, scope: "head", booted: true, hideWhitespace: false });
    vi.restoreAllMocks();
  });

  it("shows git's context text while outlines are loading, when both outlines are null, or when changed rows sit in no symbol", () => {
    const { rerender, container } = render(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline: null, newOutline: null, loaded: false, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={schedulerHunk} columns={3} path="src/review/scheduler.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    const td = container.querySelector("tr.hunk-head td");
    expect(td?.textContent).toContain("@@ -27 +31 @@ export class ReviewScheduler {");
    expect(screen.queryByTestId("hunk-symbol-label")).toBeNull();

    // When outlines are loaded, but the hunk's changed rows sit outside any symbol (e.g. top-level statement),
    // it preserves git's header text rather than dropping it (B2).
    const outsideSymbolHunk: DiffHunk = {
      header: "app.use(router);",
      oldStart: 26,
      newStart: 26,
      lines: [{ type: "add", oldNumber: null, newNumber: 26, text: "app.use(authMiddleware);" }],
    };
    const fileOutline = makeOutline([sym("function", "laterFn", 100, 120)], "new-blob");
    rerender(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline: fileOutline, newOutline: fileOutline, loaded: true, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={outsideSymbolHunk} columns={3} path="src/server.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );
    expect(td?.textContent).toContain("@@ -26 +26 @@ app.use(router);");
    expect(screen.queryByTestId("hunk-symbol-label")).toBeNull();
  });

  it("labels a change inside a top-level const object (DEFAULTS) and inside a class field initializer (JobScheduler › busyPrs)", () => {
    const oldOutline = makeOutline(
      [
        sym("constant", "DEFAULTS", 1, 6),
        sym("class", "JobScheduler", 8, 20, [sym("field", "busyPrs", 9, 13)]),
      ],
      "old-blob",
    );
    const newOutline = makeOutline(
      [
        sym("constant", "DEFAULTS", 1, 7),
        sym("class", "JobScheduler", 9, 22, [sym("field", "busyPrs", 10, 15)]),
      ],
      "new-blob",
    );

    const constHunk: DiffHunk = {
      header: "export const DEFAULTS = {",
      oldStart: 2,
      newStart: 2,
      lines: [
        { type: "context", oldNumber: 2, newNumber: 2, text: "  retries: 3," },
        { type: "add", oldNumber: null, newNumber: 3, text: "  timeoutMs: 5_000," },
      ],
    };

    const fieldHunk: DiffHunk = {
      header: "export class JobScheduler {",
      oldStart: 9,
      newStart: 10,
      lines: [
        {
          type: "context",
          oldNumber: 9,
          newNumber: 10,
          text: "  private readonly busyPrs = new Set<string>([",
        },
        { type: "add", oldNumber: null, newNumber: 11, text: '    "octo/purr#1",' },
      ],
    };

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline, newOutline, loaded: true, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={constHunk} columns={3} path="src/review/scheduler.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("hunk-symbol-label").textContent).toBe("DEFAULTS");

    rerender(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline, newOutline, loaded: true, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={fieldHunk} columns={3} path="src/review/scheduler.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("hunk-symbol-label").textContent).toBe("JobScheduler › busyPrs");
  });

  it("stops at the enclosing symbol for one-line enum and compact constructor changes while labeling multiline enum members", () => {
    const fileOutline = makeOutline(
      [
        sym("enum", "Status", 1, 1, [
          sym("enumMember", "Active", 1, 1),
          sym("enumMember", "Disabled", 1, 1),
        ]),
        sym("enum", "StatusMulti", 3, 6, [
          sym("enumMember", "Active", 4, 4),
          sym("enumMember", "Disabled", 5, 5),
        ]),
        sym("class", "JobScheduler", 8, 10, [
          sym("method", "constructor", 9, 9, [sym("field", "options", 9, 9)]),
        ]),
      ],
      "blob-same-line",
    );

    const oneLineEnumHunk: DiffHunk = {
      header: "",
      oldStart: 1,
      newStart: 1,
      lines: [
        {
          type: "del",
          oldNumber: 1,
          newNumber: null,
          text: "enum Status { Active = 1, Disabled = 2 }",
        },
        {
          type: "add",
          oldNumber: null,
          newNumber: 1,
          text: "enum Status { Active = 1, Disabled = 3 }",
        },
      ],
    };

    const compactCtorHunk: DiffHunk = {
      header: "class JobScheduler {",
      oldStart: 9,
      newStart: 9,
      lines: [
        {
          type: "del",
          oldNumber: 9,
          newNumber: null,
          text: "  constructor(private readonly options: Options) { this.ready = false; }",
        },
        {
          type: "add",
          oldNumber: null,
          newNumber: 9,
          text: "  constructor(private readonly options: Options) { this.ready = true; }",
        },
      ],
    };

    const multiLineEnumHunk: DiffHunk = {
      header: "enum StatusMulti {",
      oldStart: 5,
      newStart: 5,
      lines: [
        { type: "del", oldNumber: 5, newNumber: null, text: "  Disabled = 2," },
        { type: "add", oldNumber: null, newNumber: 5, text: "  Disabled = 3," },
      ],
    };

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline: fileOutline, newOutline: fileOutline, loaded: true, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={oneLineEnumHunk} columns={3} path="src/review/scheduler.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("hunk-symbol-label").textContent).toBe("Status");

    rerender(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline: fileOutline, newOutline: fileOutline, loaded: true, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={compactCtorHunk} columns={3} path="src/review/scheduler.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("hunk-symbol-label").textContent).toBe("JobScheduler › constructor");

    rerender(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline: fileOutline, newOutline: fileOutline, loaded: true, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={multiLineEnumHunk} columns={3} path="src/review/scheduler.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("hunk-symbol-label").textContent).toBe("StatusMulti › Disabled");
  });

  it("renders symbol names without kind words, mutes LEFT-only symbols, and merges sibling symbols into the last segment", () => {
    const oldOutline = makeOutline(
      [
        sym("class", "ReviewScheduler", 1, 70, [
          sym("method", "pump", 28, 30),
          sym("method", "nextRunnable", 32, 36),
        ]),
      ],
      "old-blob",
    );
    const newOutline = makeOutline(
      [sym("class", "ReviewScheduler", 1, 75, [sym("method", "nextRunnable", 31, 36)])],
      "new-blob",
    );

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline, newOutline, loaded: true, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={schedulerHunk} columns={3} path="src/review/scheduler.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    const label = screen.getByTestId("hunk-symbol-label");
    expect(label.textContent).toBe("ReviewScheduler › pump, nextRunnable");
    expect(container.querySelector("tr.hunk-head td")?.textContent).not.toContain("export class");

    const segs = label.querySelectorAll("[data-symbol-seg]");
    expect(segs).toHaveLength(3);
    expect(segs[0]?.textContent).toBe("ReviewScheduler");
    expect(segs[0]?.hasAttribute("data-symbol-muted")).toBe(false);
    expect(segs[1]?.textContent).toBe("pump");
    expect(segs[1]?.getAttribute("data-symbol-muted")).toBe("true");
    expect(segs[2]?.textContent).toBe("nextRunnable");
    expect(segs[2]?.hasAttribute("data-symbol-muted")).toBe(false);
  });

  it("clips hunk headers on the cell in wrap mode and split mode while keeping nowrap unified cells unclipped for sticky .hunk-lead, and caps sibling leaves at 3 with '+k more'", async () => {
    const diffCss = readFileSync(
      join(dirname(__filename), "..", "styles", "diff-canvas.css"),
      "utf-8",
    );
    const tdRuleMatch = /^tr\.hunk-head\s+td\s*\{([^}]*)\}/m.exec(diffCss);
    expect(tdRuleMatch?.[1]).toMatch(/white-space:\s*nowrap/);
    expect(tdRuleMatch?.[1]).not.toMatch(/overflow:\s*(hidden|clip|auto|scroll)/);

    const wrapSplitTdMatch =
      /table\.diff-table:not\(\.nowrap\)\s+tr\.hunk-head\s+td,\s*table\.diff-table\.split\s+tr\.hunk-head\s+td\s*\{([^}]*)\}/.exec(
        diffCss,
      );
    expect(wrapSplitTdMatch?.[1]).toMatch(/overflow:\s*hidden/);
    expect(wrapSplitTdMatch?.[1]).toMatch(/text-overflow:\s*ellipsis/);

    const nowrapHeadTextMatch =
      /table\.diff-table\.nowrap:not\(\.split\)\s+\.hunk-head-text\s*\{([^}]*)\}/.exec(diffCss);
    expect(nowrapHeadTextMatch?.[1]).toMatch(/max-width:\s*calc\(var\(--diff-pane-width/);
    expect(nowrapHeadTextMatch?.[1]).toMatch(/overflow:\s*hidden/);
    expect(nowrapHeadTextMatch?.[1]).toMatch(/text-overflow:\s*ellipsis/);

    const labelTsx = readFileSync(join(dirname(__filename), "HunkSymbolLabel.tsx"), "utf-8");
    const labelRuleMatch = /const symbolLabelClass = css\(\{([^}]*)\}\);/.exec(labelTsx);
    expect(labelRuleMatch?.[1]).toMatch(/display:\s*"inline"/);
    expect(labelRuleMatch?.[1]).not.toMatch(/overflow/);

    const methods = Array.from({ length: 12 }, (_, i) =>
      sym("method", `method${i + 1}`, (i + 1) * 5, (i + 1) * 5 + 3),
    );
    const outline12 = makeOutline([sym("class", "BigWidget", 1, 100, methods)], "b12");
    const hunk12: DiffHunk = {
      header: "export class BigWidget {",
      oldStart: 1,
      newStart: 1,
      lines: Array.from({ length: 12 }, (_, i) => ({
        type: "add" as const,
        oldNumber: null,
        newNumber: (i + 1) * 5 + 1,
        text: "  return;",
      })),
    };

    render(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline: outline12, newOutline: outline12, loaded: true, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={hunk12} columns={3} path="src/app/Big.tsx" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    const label = screen.getByTestId("hunk-symbol-label");
    expect(label.textContent).toBe("BigWidget › method1, method2, method3, +9 more");

    // Hidden leaves behind `+9 more` can be expanded from the menu
    fireEvent.click(screen.getByRole("button", { name: "9 more symbols" }));
    const m4Item = await screen.findByText("method4");
    fireEvent.click(m4Item);
    expect(useUi.getState().symbolView["src/app/Big.tsx"]?.expanded).toEqual(["20:method:method4"]);
  });

  it("quotes describe/it test titles, folds outer ancestors into the … crumb menu in a narrow pane, and expands on click", async () => {
    const oldOutline = makeOutline([
      sym("test", "ReviewScheduler", 6, 23, [sym("test", "retries", 7, 22)]),
    ]);
    const newOutline = makeOutline([
      sym("test", "ReviewScheduler", 6, 30, [
        sym("test", "retries", 7, 29, [
          sym("test", "when the job is aborted", 24, 26, [sym("test", "gives up at once", 25, 25)]),
        ]),
      ]),
    ]);

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline, newOutline, loaded: true, narrow: false }}
        >
          <table>
            <tbody>
              <HunkHead hunk={testHunk} columns={3} path="src/review/scheduler.test.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    const wideLabel = screen.getByTestId("hunk-symbol-label");
    expect(wideLabel.textContent).toBe('"ReviewScheduler" › "retries" › "when the job is aborted"');

    // Switch to narrow pane: ancestors fold into `…` button
    rerender(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider value={{ oldOutline, newOutline, loaded: true, narrow: true }}>
          <table>
            <tbody>
              <HunkHead hunk={testHunk} columns={3} path="src/review/scheduler.test.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    const narrowLabel = screen.getByTestId("hunk-symbol-label");
    expect(narrowLabel.textContent).toBe('… › "when the job is aborted"');

    const foldBtn = screen.getByRole("button", { name: "Enclosing symbols" });
    fireEvent.click(foldBtn);

    await waitFor(() => {
      expect(screen.getByText("Inside")).toBeTruthy();
    });
    const item1 = screen.getByText('"ReviewScheduler"');
    expect(item1.getAttribute("data-mono")).toBe("");
    expect(screen.getByText(":6")).toBeTruthy();
    const item2 = screen.getByText('"retries"');
    expect(item2.getAttribute("data-mono")).toBe("");
    expect(screen.getByText(":7")).toBeTruthy();

    // Clicking an ancestor in the narrow-pane menu expands that symbol
    fireEvent.click(item1);
    expect(useUi.getState().symbolView["src/review/scheduler.test.ts"]?.expanded).toEqual([
      "6:test:ReviewScheduler",
    ]);
  });

  it("crumb menus: ArrowDown opens both the … ancestors menu and the +N more leaves menu, and Tab after open returns focus to the trigger", async () => {
    const methods = Array.from({ length: 6 }, (_, i) =>
      sym("method", `method${i + 1}`, (i + 1) * 5, (i + 1) * 5 + 3),
    );
    const outline = makeOutline([sym("class", "BigWidget", 1, 50, methods)]);
    const multiHunk: DiffHunk = {
      header: "export class BigWidget {",
      oldStart: 1,
      newStart: 1,
      lines: methods.map((_, i) => ({
        type: "add" as const,
        oldNumber: null,
        newNumber: (i + 1) * 5 + 1,
        text: "  return;",
      })),
    };

    render(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{ oldOutline: outline, newOutline: outline, loaded: true, narrow: true }}
        >
          <table>
            <tbody>
              <HunkHead hunk={multiHunk} columns={3} path="src/app/Big.tsx" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    // 1. Ancestors crumb menu (`…`)
    const ancestorsTrigger = screen.getByRole("button", { name: "Enclosing symbols" });
    ancestorsTrigger.focus();
    expect(document.activeElement).toBe(ancestorsTrigger);

    // ArrowDown on focused trigger opens the ancestors menu
    fireEvent.keyDown(ancestorsTrigger, { key: "ArrowDown" });
    await waitFor(() => {
      expect(screen.getByText("Inside")).toBeTruthy();
    });

    // Pressing Tab inside the open menu closes it and restores focus to the same trigger element
    fireEvent.keyDown(screen.getByText("Inside"), { key: "Tab" });
    await waitFor(() => {
      expect(screen.queryByText("Inside")).toBeNull();
    });
    expect(document.activeElement).toBe(ancestorsTrigger);

    // Opening with click and pressing Tab also restores focus to the trigger
    fireEvent.click(ancestorsTrigger);
    await waitFor(() => {
      expect(screen.getByText("Inside")).toBeTruthy();
    });
    fireEvent.keyDown(screen.getByText("Inside"), { key: "Tab" });
    await waitFor(() => {
      expect(screen.queryByText("Inside")).toBeNull();
    });
    expect(document.activeElement).toBe(ancestorsTrigger);

    // 2. More-leaves menu (`+3 more`)
    const moreTrigger = screen.getByRole("button", { name: "3 more symbols" });
    moreTrigger.focus();
    expect(document.activeElement).toBe(moreTrigger);

    // ArrowDown on focused trigger opens the more-leaves menu
    fireEvent.keyDown(moreTrigger, { key: "ArrowDown" });
    await waitFor(() => {
      expect(screen.getByText("More symbols")).toBeTruthy();
    });

    // Pressing Tab inside the open menu closes it and restores focus to the trigger
    fireEvent.keyDown(screen.getByText("More symbols"), { key: "Tab" });
    await waitFor(() => {
      expect(screen.queryByText("More symbols")).toBeNull();
    });
    expect(document.activeElement).toBe(moreTrigger);

    // Opening with click and pressing Tab also restores focus to the trigger
    fireEvent.click(moreTrigger);
    await waitFor(() => {
      expect(screen.getByText("More symbols")).toBeTruthy();
    });
    fireEvent.keyDown(screen.getByText("More symbols"), { key: "Tab" });
    await waitFor(() => {
      expect(screen.queryByText("More symbols")).toBeNull();
    });
    expect(document.activeElement).toBe(moreTrigger);
  });

  it("hovercard aria-describedby: a path or symbol name with spaces produces a valid single whitespace-free id that points at the tooltip", () => {
    vi.useFakeTimers();
    try {
      const outline = makeOutline([sym("test", "when the job is aborted", 20, 30)], "new-blob");
      render(
        <QueryClientProvider client={queryClient}>
          <FileSymbolsContext.Provider
            value={{
              oldOutline: outline,
              newOutline: outline,
              loaded: true,
              narrow: false,
              path: "src/my file.test.ts",
            }}
          >
            <table>
              <tbody>
                <HunkHead hunk={testHunk} columns={3} path="src/my file.test.ts" />
              </tbody>
            </table>
          </FileSymbolsContext.Provider>
        </QueryClientProvider>,
      );

      const segBtn = screen.getByRole("button", { name: '"when the job is aborted"' });
      fireEvent.mouseEnter(segBtn);
      act(() => {
        vi.advanceTimersByTime(350);
      });

      const describedBy = segBtn.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(describedBy).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(describedBy).not.toMatch(/\s/);

      const tooltipEl = document.getElementById(describedBy!);
      expect(tooltipEl).not.toBeNull();
      expect(tooltipEl?.textContent).toContain('"when the job is aborted"');
    } finally {
      vi.useRealTimers();
    }
  });

  it("integrates with FileDiffBody and refetches symbols on whitespace-mode and move-index-updated events", async () => {
    const session = makeSession({
      snapshotId: "snap-1",
      headFiles: [
        {
          path: "src/review/scheduler.ts",
          oldPath: "src/review/scheduler.ts",
          status: "modified",
          blob: "new-blob",
          reviewed: false,
          additions: 1,
          deletions: 2,
          generated: false,
        },
      ],
    });
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, session);

    const diffFile: DiffFile = {
      path: "src/review/scheduler.ts",
      oldPath: "src/review/scheduler.ts",
      displayPath: "src/review/scheduler.ts",
      oldBlob: "old-blob",
      newBlob: "new-blob",
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 2,
      hunks: [schedulerHunk],
    };
    queryClient.setQueryData(
      diffQuery(fixtureRef, "snap-1", "head", "src/review/scheduler.ts", 3, false).queryKey,
      {
        revs: { left: session.base, right: session.head },
        files: [diffFile],
        whitespaceOnly: false,
      },
    );

    const symbolsPayload: FileSymbolsPayload = {
      oldOutline: makeOutline(
        [
          sym("class", "ReviewScheduler", 1, 70, [
            sym("method", "pump", 28, 30),
            sym("method", "nextRunnable", 32, 36),
          ]),
        ],
        "old-blob",
      ),
      newOutline: makeOutline(
        [sym("class", "ReviewScheduler", 1, 75, [sym("method", "nextRunnable", 31, 36)])],
        "new-blob",
      ),
      changed: [],
      formattingOnlyRuns: [],
    };
    queryClient.setQueryData(
      symbolsQuery(fixtureRef, "snap-1", "head", "src/review/scheduler.ts", "shown").queryKey,
      symbolsPayload,
    );

    render(
      <QueryClientProvider client={queryClient}>
        <PaneWidthContext.Provider value={{ current: 900 }}>
          <FileDiffBody path="src/review/scheduler.ts" targetAnchor={null} loading={null} />
        </PaneWidthContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("hunk-symbol-label").textContent).toBe(
        "ReviewScheduler › pump, nextRunnable",
      );
    });

    const key = symbolsKey(fixtureRef, "snap-1", "head", "src/review/scheduler.ts", "shown");
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);

    act(() => {
      handleMoveIndexUpdated(
        JSON.stringify({
          locator: fixtureRef.locator,
          repoPath: fixtureRef.repoPath,
          number: fixtureRef.number,
          scope: "head",
          base: session.base,
          head: session.head,
        }),
      );
    });

    await waitFor(() => {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    });

    // Re-seed as fresh and verify whitespace-mode event invalidates it too
    queryClient.setQueryData(key, symbolsPayload);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);

    act(() => {
      handleWhitespaceModeChanged(JSON.stringify({ mode: "hidden" }));
    });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("FileDiffBody rejects stale symbol outlines whose blob oids do not match the diff file's blobs, and folds ancestors when PaneWidthContext is narrow", async () => {
    const session = makeSession({
      snapshotId: "snap-1",
      headFiles: [
        {
          path: "src/review/scheduler.test.ts",
          oldPath: "src/review/scheduler.test.ts",
          status: "modified",
          blob: "expected-new-blob",
          reviewed: false,
          additions: 3,
          deletions: 0,
          generated: false,
        },
      ],
    });
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, session);

    const diffFile: DiffFile = {
      path: "src/review/scheduler.test.ts",
      oldPath: "src/review/scheduler.test.ts",
      displayPath: "src/review/scheduler.test.ts",
      oldBlob: "expected-old-blob",
      newBlob: "expected-new-blob",
      status: "modified",
      binary: false,
      additions: 3,
      deletions: 0,
      hunks: [testHunk],
    };
    queryClient.setQueryData(
      diffQuery(fixtureRef, "snap-1", "head", "src/review/scheduler.test.ts", 3, false).queryKey,
      {
        revs: { left: session.base, right: session.head },
        files: [diffFile],
        whitespaceOnly: false,
      },
    );

    // 1. Seed symbolsQuery with STALE blob oids ("stale-old", "stale-new") -> must fall back to git's hunk.header
    const stalePayload: FileSymbolsPayload = {
      oldOutline: makeOutline(
        [sym("test", "ReviewScheduler", 6, 23, [sym("test", "retries", 7, 22)])],
        "stale-old",
      ),
      newOutline: makeOutline(
        [
          sym("test", "ReviewScheduler", 6, 30, [
            sym("test", "retries", 7, 29, [sym("test", "when the job is aborted", 24, 26)]),
          ]),
        ],
        "stale-new",
      ),
      changed: [],
      formattingOnlyRuns: [],
    };
    const key = symbolsKey(fixtureRef, "snap-1", "head", "src/review/scheduler.test.ts", "shown");
    queryClient.setQueryData(key, stalePayload);

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <PaneWidthContext.Provider value={{ current: 420 }}>
          <FileDiffBody path="src/review/scheduler.test.ts" targetAnchor={null} loading={null} />
        </PaneWidthContext.Provider>
      </QueryClientProvider>,
    );

    expect(screen.queryByTestId("hunk-symbol-label")).toBeNull();
    expect(container.querySelector("tr.hunk-head td")?.textContent).toContain(
      '@@ -20 +20 @@ describe("ReviewScheduler", () => {',
    );

    // 2. Update symbolsQuery with matching blob oids ("expected-old-blob", "expected-new-blob") under narrow PaneWidthContext (420px) -> folds ancestors into `… ›`
    const matchingPayload: FileSymbolsPayload = {
      oldOutline: makeOutline(stalePayload.oldOutline!.symbols, "expected-old-blob"),
      newOutline: makeOutline(stalePayload.newOutline!.symbols, "expected-new-blob"),
      changed: [],
      formattingOnlyRuns: [],
    };
    act(() => {
      queryClient.setQueryData(key, matchingPayload);
    });

    await waitFor(() => {
      expect(screen.getByTestId("hunk-symbol-label").textContent).toBe(
        '… › "when the job is aborted"',
      );
    });
  });

  it("shows a hovercard with signature lines (startLine..headerEndLine) and 'Show all of run() · N more lines' on RIGHT segments, and keeps LEFT-only segments non-clickable (§3)", async () => {
    vi.useFakeTimers();
    try {
      const oldOutline = makeOutline(
        [
          sym("class", "ReviewScheduler", 1, 70, [
            sym("method", "pump", 28, 30),
            sym("method", "run", 45, 65, [], 46),
          ]),
        ],
        "old-blob",
      );
      const newOutline = makeOutline(
        [sym("class", "ReviewScheduler", 1, 75, [sym("method", "run", 53, 70, [], 54)])],
        "new-blob",
      );

      const hunk: DiffHunk = {
        header: "export class ReviewScheduler {",
        oldStart: 47,
        newStart: 60,
        lines: [
          { type: "del", oldNumber: 28, newNumber: null, text: "  private pump() {}" },
          { type: "context", oldNumber: 47, newNumber: 60, text: "    return result;" },
          { type: "add", oldNumber: null, newNumber: 61, text: "    attempt += 1;" },
          { type: "context", oldNumber: 48, newNumber: 62, text: "  }" },
        ],
      };

      const highlightedRight = Array.from({ length: 75 }, (_, i) => `<span>line ${i + 1}</span>`);
      highlightedRight[52] =
        '    <span class="hl-kw">private</span> <span class="hl-fn">run</span>(';
      highlightedRight[53] = "      job: Job,";

      render(
        <QueryClientProvider client={queryClient}>
          <FileSymbolsContext.Provider
            value={{
              oldOutline,
              newOutline,
              loaded: true,
              narrow: false,
              path: "src/review/scheduler.ts",
              highlightedRightLines: highlightedRight,
            }}
          >
            <table>
              <tbody>
                <HunkHead hunk={hunk} columns={3} path="src/review/scheduler.ts" />
              </tbody>
            </table>
          </FileSymbolsContext.Provider>
        </QueryClientProvider>,
      );

      const pumpSeg = screen.getByText("pump");
      expect(pumpSeg.tagName).toBe("SPAN");
      expect(pumpSeg.getAttribute("data-symbol-muted")).toBe("true");
      fireEvent.click(pumpSeg);
      expect(useUi.getState().symbolView["src/review/scheduler.ts"]).toBeUndefined();

      const runBtn = screen.getByRole("button", { name: "run" });
      fireEvent.mouseEnter(runBtn);
      act(() => {
        vi.advanceTimersByTime(350);
      });

      const sig = screen.getByTestId("hunk-symbol-hovercard-sig");
      expect(sig.textContent).toBe("private run(\n  job: Job,");
      // run spans 53..70 (18 lines), hunk has 60, 61, 62 (3 lines) -> 15 more lines
      expect(screen.getByText("Show all of run() · 15 more lines")).toBeTruthy();
      expect(screen.getByText("⇧X")).toBeTruthy();

      // Clicking `run` expands it, lights the segment, and shows "context expanded to run()"
      fireEvent.click(runBtn);
      expect(useUi.getState().symbolView["src/review/scheduler.ts"]?.expanded).toEqual([
        "53:method:run",
      ]);
      expect(runBtn.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByTestId("hunk-expanded-symbol-note").textContent).toBe(
        "context expanded to run()",
      );

      // Hovering `run` while expanded shows "Collapse run()" (F4)
      fireEvent.mouseEnter(runBtn);
      act(() => {
        vi.advanceTimersByTime(350);
      });
      expect(screen.getByText("Collapse run()")).toBeTruthy();

      // Clicking `run` again collapses it
      fireEvent.click(runBtn);
      expect(useUi.getState().symbolView["src/review/scheduler.ts"]?.expanded).toEqual([]);
      expect(runBtn.getAttribute("aria-pressed")).toBe("false");
      expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a fully visible function segment as plain text (not a button) with 'Shown in full' hovercard, while partially visible functions and foldable classes stay interactive", async () => {
    vi.useFakeTimers();
    try {
      const constructorSym = sym("method", "constructor", 2, 5, [], 2);
      const saveSym = sym("method", "save", 6, 8, [], 6);
      const settingsCls = sym("class", "Settings", 1, 9, [constructorSym, saveSym], 1);
      const retryPolicySym = sym("function", "retryPolicy", 10, 15);
      const cachePolicySym = sym("function", "cachePolicy", 20, 30);

      const outline = makeOutline([settingsCls, retryPolicySym, cachePolicySym], "b-test");

      // Hunk 1: retryPolicy is fully visible (10..15)
      const fullFnHunk: DiffHunk = {
        header: "export function retryPolicy() {",
        oldStart: 10,
        newStart: 10,
        lines: [
          {
            type: "context",
            oldNumber: 10,
            newNumber: 10,
            text: "export function retryPolicy() {",
          },
          { type: "context", oldNumber: 11, newNumber: 11, text: "  const max = 3;" },
          { type: "del", oldNumber: 12, newNumber: null, text: "  return max * 1;" },
          { type: "add", oldNumber: null, newNumber: 12, text: "  return max * 2;" },
          { type: "context", oldNumber: 13, newNumber: 13, text: "}" },
          { type: "context", oldNumber: 14, newNumber: 14, text: "" },
          { type: "context", oldNumber: 15, newNumber: 15, text: "" },
        ],
      };

      // Hunk 2: cachePolicy is partially visible (only 22..25 present out of 20..30)
      const partialFnHunk: DiffHunk = {
        header: "export function cachePolicy() {",
        oldStart: 22,
        newStart: 22,
        lines: [
          { type: "context", oldNumber: 22, newNumber: 22, text: "  const ttl = 60;" },
          { type: "add", oldNumber: null, newNumber: 23, text: "  const fresh = true;" },
          { type: "context", oldNumber: 24, newNumber: 24, text: "  return ttl;" },
          { type: "context", oldNumber: 25, newNumber: 25, text: "}" },
        ],
      };

      // Hunk 3: Settings is fully visible (1..9) and has unchanged constructor (2..5)
      const fullClsHunk: DiffHunk = {
        header: "export class Settings {",
        oldStart: 1,
        newStart: 1,
        lines: [
          { type: "context", oldNumber: 1, newNumber: 1, text: "export class Settings {" },
          { type: "context", oldNumber: 2, newNumber: 2, text: "  constructor() {" },
          { type: "context", oldNumber: 3, newNumber: 3, text: "    this.ready = true;" },
          { type: "context", oldNumber: 4, newNumber: 4, text: "  }" },
          { type: "context", oldNumber: 5, newNumber: 5, text: "" },
          { type: "del", oldNumber: 6, newNumber: null, text: "  save() { return 0; }" },
          { type: "add", oldNumber: null, newNumber: 6, text: "  save() { return 1; }" },
          { type: "context", oldNumber: 7, newNumber: 7, text: "  }" },
          { type: "context", oldNumber: 8, newNumber: 8, text: "}" },
          { type: "context", oldNumber: 9, newNumber: 9, text: "" },
        ],
      };

      // Render Hunk 1 (fully visible function)
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <FileSymbolsContext.Provider
            value={{
              oldOutline: outline,
              newOutline: outline,
              loaded: true,
              narrow: false,
              baseHunks: [fullFnHunk],
            }}
          >
            <table>
              <tbody>
                <HunkHead hunk={fullFnHunk} columns={3} path="src/settings.ts" />
              </tbody>
            </table>
          </FileSymbolsContext.Provider>
        </QueryClientProvider>,
      );

      // Fully visible function: NOT a button
      expect(screen.queryByRole("button", { name: "retryPolicy" })).toBeNull();
      const retrySpan = screen.getByText("retryPolicy");
      expect(retrySpan.tagName).toBe("SPAN");
      expect(retrySpan.hasAttribute("data-symbol-seg")).toBe(true);
      expect(retrySpan.hasAttribute("data-symbol-clickable")).toBe(false);

      // Hovering fully visible function: hovercard shows sig and "Shown in full", no action button
      fireEvent.mouseEnter(retrySpan);
      act(() => {
        vi.advanceTimersByTime(350);
      });

      expect(screen.getByTestId("hunk-symbol-hovercard-sig")).toBeTruthy();
      expect(screen.getByTestId("hunk-symbol-hovercard-status").textContent).toBe("Shown in full");
      expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
      expect(screen.queryByText("⇧X")).toBeNull();

      fireEvent.mouseLeave(retrySpan);
      act(() => {
        vi.advanceTimersByTime(150);
      });

      // Render Hunk 2 (partially visible function)
      rerender(
        <QueryClientProvider client={queryClient}>
          <FileSymbolsContext.Provider
            value={{
              oldOutline: outline,
              newOutline: outline,
              loaded: true,
              narrow: false,
              baseHunks: [partialFnHunk],
            }}
          >
            <table>
              <tbody>
                <HunkHead hunk={partialFnHunk} columns={3} path="src/settings.ts" />
              </tbody>
            </table>
          </FileSymbolsContext.Provider>
        </QueryClientProvider>,
      );

      // Partially visible function: IS a button
      const cacheBtn = screen.getByRole("button", { name: "cachePolicy" });
      expect(cacheBtn.getAttribute("data-symbol-clickable")).toBe("true");

      // Render Hunk 3 (fully visible class with unchanged members)
      rerender(
        <QueryClientProvider client={queryClient}>
          <FileSymbolsContext.Provider
            value={{
              oldOutline: outline,
              newOutline: outline,
              loaded: true,
              narrow: false,
              baseHunks: [fullClsHunk],
            }}
          >
            <table>
              <tbody>
                <HunkHead hunk={fullClsHunk} columns={3} path="src/settings.ts" />
              </tbody>
            </table>
          </FileSymbolsContext.Provider>
        </QueryClientProvider>,
      );

      // Fully visible class with unchanged constructor: IS a button (stays interactive for folding)
      const settingsBtn = screen.getByRole("button", { name: "Settings" });
      expect(settingsBtn.getAttribute("data-symbol-clickable")).toBe("true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a fully visible class as plain text (not a button) when its unchanged members are pinned", () => {
    const constructorSym = sym("method", "constructor", 2, 5, [], 2);
    const saveSym = sym("method", "save", 6, 8, [], 6);
    const settingsCls = sym("class", "Settings", 1, 9, [constructorSym, saveSym], 1);
    const outline = makeOutline([settingsCls], "b-test");

    const fullClsHunk: DiffHunk = {
      header: "export class Settings {",
      oldStart: 1,
      newStart: 1,
      lines: [
        { type: "context", oldNumber: 1, newNumber: 1, text: "export class Settings {" },
        { type: "context", oldNumber: 2, newNumber: 2, text: "  constructor() {" },
        { type: "context", oldNumber: 3, newNumber: 3, text: "    this.ready = true;" },
        { type: "context", oldNumber: 4, newNumber: 4, text: "  }" },
        { type: "context", oldNumber: 5, newNumber: 5, text: "" },
        { type: "del", oldNumber: 6, newNumber: null, text: "  save() { return 0; }" },
        { type: "add", oldNumber: null, newNumber: 6, text: "  save() { return 1; }" },
        { type: "context", oldNumber: 7, newNumber: 7, text: "  }" },
        { type: "context", oldNumber: 8, newNumber: 8, text: "}" },
        { type: "context", oldNumber: 9, newNumber: 9, text: "" },
      ],
    };

    render(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{
            oldOutline: outline,
            newOutline: outline,
            loaded: true,
            narrow: false,
            baseHunks: [fullClsHunk],
            pinnedLineKeys: new Set(["RIGHT:3"]),
          }}
        >
          <table>
            <tbody>
              <HunkHead hunk={fullClsHunk} columns={3} path="src/settings.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    // Because line 3 is pinned, constructor cannot fold -> Settings is inert (not a button):
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
    const settingsSpan = screen.getByText("Settings");
    expect(settingsSpan.tagName).toBe("SPAN");
    expect(settingsSpan.hasAttribute("data-symbol-clickable")).toBe(false);
  });

  it("renders expanded symbol names in 'context expanded to A, B' as interactive buttons with hovercards, and offers Collapse in +N more and … crumb menus", async () => {
    const methods = Array.from({ length: 6 }, (_, i) =>
      sym("method", `method${i + 1}`, (i + 1) * 10, (i + 1) * 10 + 6, [], (i + 1) * 10),
    );
    const cls = sym("class", "JobScheduler", 5, 80, methods, 5);
    const outline = makeOutline([cls], "b-exp");
    const hunk: DiffHunk = {
      header: "export class JobScheduler {",
      oldStart: 10,
      newStart: 10,
      lines: methods.map((_, i) => ({
        type: "add" as const,
        oldNumber: null,
        newNumber: (i + 1) * 10 + 1,
        text: "  return;",
      })),
    };

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{
            oldOutline: outline,
            newOutline: outline,
            loaded: true,
            narrow: false,
            path: "src/review/scheduler.ts",
            baseHunks: [hunk],
            splicedSymbols: [cls, methods[3]!],
          }}
        >
          <table>
            <tbody>
              <HunkHead hunk={hunk} columns={3} path="src/review/scheduler.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    const note = screen.getByTestId("hunk-expanded-symbol-note");
    expect(note.textContent).toBe("context expanded to JobScheduler, method4()");

    const collapseClsBtn = screen.getByRole("button", { name: "Collapse JobScheduler" });
    const collapseM4Btn = screen.getByRole("button", { name: "Collapse method4()" });
    expect(collapseClsBtn.hasAttribute("data-symbol-seg")).toBe(true);
    expect(collapseClsBtn.getAttribute("data-symbol-clickable")).toBe("true");
    expect(collapseClsBtn.getAttribute("data-expanded")).toBe("true");
    expect(collapseClsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(collapseM4Btn.getAttribute("aria-pressed")).toBe("true");

    // Keyboard focus on the note button opens the hovercard offering "Collapse JobScheduler"
    fireEvent.focus(collapseClsBtn);
    const hoverAction = await screen.findByText("Collapse JobScheduler");
    expect(hoverAction.closest("button")?.getAttribute("data-testid")).toBe(
      "hunk-symbol-hovercard-action",
    );
    fireEvent.blur(collapseClsBtn);

    // +3 more menu offers Collapse for expanded method4
    fireEvent.click(screen.getByRole("button", { name: "3 more symbols" }));
    const m4MenuItem = await screen.findByRole("menuitem", { name: "Collapse method4()" });
    expect(m4MenuItem.getAttribute("data-expanded")).toBe("true");
    expect(m4MenuItem.textContent).toContain("Collapse");
    fireEvent.click(m4MenuItem);

    // Narrow mode `…` ancestors menu offers Collapse for expanded JobScheduler
    rerender(
      <QueryClientProvider client={queryClient}>
        <FileSymbolsContext.Provider
          value={{
            oldOutline: outline,
            newOutline: outline,
            loaded: true,
            narrow: true,
            path: "src/review/scheduler.ts",
            baseHunks: [hunk],
            splicedSymbols: [cls],
          }}
        >
          <table>
            <tbody>
              <HunkHead hunk={hunk} columns={3} path="src/review/scheduler.ts" />
            </tbody>
          </table>
        </FileSymbolsContext.Provider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Enclosing symbols" }));
    const clsMenuItem = await screen.findByRole("menuitem", { name: "Collapse JobScheduler" });
    expect(clsMenuItem.getAttribute("data-expanded")).toBe("true");
    expect(clsMenuItem.textContent).toContain("Collapse");
  });

  it("shows a muted 'formatting only' note when every changed row of the rendered hunk falls inside formattingOnlyRuns, without hiding rows or altering review counts (§6)", async () => {
    const snapshotHunk: DiffHunk = {
      header: "export class ReviewScheduler {",
      oldStart: 76,
      newStart: 83,
      lines: [
        { type: "context", oldNumber: 76, newNumber: 83, text: "  }" },
        { type: "context", oldNumber: 77, newNumber: 84, text: "" },
        {
          type: "context",
          oldNumber: 78,
          newNumber: 85,
          text: "  snapshot(): { queued: number[]; running: number } {",
        },
        { type: "del", oldNumber: 79, newNumber: null, text: "    return {" },
        {
          type: "del",
          oldNumber: 80,
          newNumber: null,
          text: "      queued: this.queue.map((job) => job.pr),",
        },
        { type: "del", oldNumber: 81, newNumber: null, text: "      running: this.running," },
        { type: "del", oldNumber: 82, newNumber: null, text: "    };" },
        {
          type: "add",
          oldNumber: null,
          newNumber: 86,
          text: "    return { queued: this.queue.map((job) => job.pr), running: this.running };",
        },
        { type: "context", oldNumber: 83, newNumber: 87, text: "  }" },
      ],
    };

    const mixedHunk: DiffHunk = {
      header: "export class ReviewScheduler {",
      oldStart: 92,
      newStart: 96,
      lines: [
        { type: "context", oldNumber: 92, newNumber: 96, text: "  }" },
        { type: "del", oldNumber: 93, newNumber: null, text: "  return 1;" },
        { type: "add", oldNumber: null, newNumber: 97, text: "  return 2;" },
      ],
    };

    const session = makeSession({
      snapshotId: "snap-fmt",
      headFiles: [
        {
          path: "src/review/scheduler.ts",
          oldPath: "src/review/scheduler.ts",
          status: "modified",
          blob: "new-blob",
          reviewed: false,
          additions: 2,
          deletions: 5,
          generated: false,
        },
      ],
    });
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, session);

    const diffFile: DiffFile = {
      path: "src/review/scheduler.ts",
      oldPath: "src/review/scheduler.ts",
      displayPath: "src/review/scheduler.ts",
      oldBlob: "old-blob",
      newBlob: "new-blob",
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 5,
      hunks: [snapshotHunk, mixedHunk],
    };
    queryClient.setQueryData(
      diffQuery(fixtureRef, "snap-fmt", "head", "src/review/scheduler.ts", 3, false).queryKey,
      {
        revs: { left: session.base, right: session.head },
        files: [diffFile],
        whitespaceOnly: false,
      },
    );

    const symbolsPayload: FileSymbolsPayload = {
      oldOutline: makeOutline(
        [
          sym("class", "ReviewScheduler", 1, 100, [
            sym("method", "snapshot", 78, 83),
            sym("method", "isRetryable", 90, 99),
          ]),
        ],
        "old-blob",
      ),
      newOutline: makeOutline(
        [
          sym("class", "ReviewScheduler", 1, 100, [
            sym("method", "snapshot", 85, 87),
            sym("method", "isRetryable", 94, 99),
          ]),
        ],
        "new-blob",
      ),
      changed: [],
      formattingOnlyRuns: [{ oldStart: 79, oldEnd: 82, newStart: 86, newEnd: 86 }],
    };
    queryClient.setQueryData(
      symbolsQuery(fixtureRef, "snap-fmt", "head", "src/review/scheduler.ts", "shown").queryKey,
      symbolsPayload,
    );

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <PaneWidthContext.Provider value={{ current: 900 }}>
          <FileDiffBody path="src/review/scheduler.ts" targetAnchor={null} loading={null} />
        </PaneWidthContext.Provider>
      </QueryClientProvider>,
    );

    const heads = await waitFor(() => {
      const found = container.querySelectorAll("tr.hunk-head");
      expect(found).toHaveLength(2);
      return found;
    });

    // First hunk (snapshot): every changed row (79..82 -> 86) falls in formattingOnlyRuns
    const firstHead = heads[0]!;
    expect(firstHead.querySelector('[data-testid="hunk-symbol-label"]')?.textContent).toBe(
      "ReviewScheduler › snapshot",
    );
    const firstNote = firstHead.querySelector(".hunk-head-note");
    expect(firstNote?.textContent).toBe("formatting only");
    expect(firstHead.querySelector(".hunk-progress")?.textContent).toBe("5 left");

    // Second hunk (isRetryable): changed rows (93 -> 97) are outside formattingOnlyRuns
    const secondHead = heads[1]!;
    expect(secondHead.querySelector('[data-testid="hunk-symbol-label"]')?.textContent).toBe(
      "ReviewScheduler › isRetryable",
    );
    expect(secondHead.querySelector(".hunk-head-note")).toBeNull();

    // formatting-updated event invalidates the symbols query
    const key = symbolsKey(fixtureRef, "snap-fmt", "head", "src/review/scheduler.ts", "shown");
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    act(() => {
      handleFormattingUpdated(
        JSON.stringify({
          locator: fixtureRef.locator,
          repoPath: fixtureRef.repoPath,
          number: fixtureRef.number,
          scope: "head",
          path: "src/review/scheduler.ts",
        }),
      );
    });
    await waitFor(() => {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    });
  });

  it("joins 'formatting only' and 'context expanded around a comment' with ' · ' and rejects stale formattingOnlyRuns when blobs differ and outlines are null", async () => {
    const expandedFormattingHunk: DiffHunk = {
      header: "",
      oldStart: 1,
      newStart: 1,
      expanded: true,
      lines: [
        { type: "del", oldNumber: 1, newNumber: null, text: '{"a":1}' },
        { type: "add", oldNumber: null, newNumber: 1, text: "{\n" },
        { type: "add", oldNumber: null, newNumber: 2, text: '  "a": 1\n' },
        { type: "add", oldNumber: null, newNumber: 3, text: "}" },
      ],
    };

    const session = makeSession({
      snapshotId: "snap-json",
      headFiles: [
        {
          path: "config.json",
          oldPath: "config.json",
          status: "modified",
          blob: "json-new-2",
          reviewed: false,
          additions: 3,
          deletions: 1,
          generated: false,
        },
      ],
    });
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, session);

    const diffFile: DiffFile = {
      path: "config.json",
      oldPath: "config.json",
      displayPath: "config.json",
      oldBlob: "json-old-2",
      newBlob: "json-new-2",
      status: "modified",
      binary: false,
      additions: 3,
      deletions: 1,
      hunks: [expandedFormattingHunk],
    };
    queryClient.setQueryData(
      diffQuery(fixtureRef, "snap-json", "head", "config.json", 3, false).queryKey,
      {
        revs: { left: session.base, right: session.head },
        files: [diffFile],
        whitespaceOnly: false,
      },
    );

    // 1. Stale payload with mismatched oldBlob/newBlob and null outlines must NOT mark the hunk formatting-only
    const key = symbolsKey(fixtureRef, "snap-json", "head", "config.json", "shown");
    queryClient.setQueryData<FileSymbolsPayload>(key, {
      oldBlob: "json-old-1",
      newBlob: "json-new-1",
      oldOutline: null,
      newOutline: null,
      changed: [],
      formattingOnlyRuns: [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 3 }],
    });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <PaneWidthContext.Provider value={{ current: 900 }}>
          <FileDiffBody path="config.json" targetAnchor={null} loading={null} />
        </PaneWidthContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const notes = container.querySelectorAll("tr.hunk-head .hunk-head-note");
      expect(notes).toHaveLength(1);
      expect(notes[0]?.textContent).toBe("context expanded around a comment");
    });

    // 2. Matching oldBlob/newBlob marks the hunk formatting-only and joins with " · "
    act(() => {
      queryClient.setQueryData<FileSymbolsPayload>(key, {
        oldBlob: "json-old-2",
        newBlob: "json-new-2",
        oldOutline: null,
        newOutline: null,
        changed: [],
        formattingOnlyRuns: [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 3 }],
      });
    });

    await waitFor(() => {
      const notes = container.querySelectorAll("tr.hunk-head .hunk-head-note");
      expect(notes).toHaveLength(1);
      expect(notes[0]?.textContent).toBe("formatting only · context expanded around a comment");
    });
  });

  it("cancels an in-flight symbols request and refetches when formatting-updated arrives before the first response resolves", async () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "fmt-race" }),
    );

    let resolveFirst!: (value: FileSymbolsPayload) => void;
    let calls = 0;
    const pending = new Promise<FileSymbolsPayload>((resolve) => {
      resolveFirst = resolve;
    });

    const observer = new QueryObserver(queryClient, {
      ...symbolsQuery(fixtureRef, "fmt-race", "head", "f.ts", "shown"),
      queryFn: () => {
        calls++;
        return calls === 1
          ? pending
          : Promise.resolve({
              oldBlob: "o1",
              newBlob: "n1",
              oldOutline: null,
              newOutline: null,
              changed: [],
              formattingOnlyRuns: [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 2 }],
            });
      },
    });
    const unsub = observer.subscribe(() => {});
    try {
      await Promise.resolve();
      expect(calls).toBe(1);

      const handled = handleFormattingUpdated(
        JSON.stringify({ ...fixtureRef, scope: "head", path: "f.ts" }),
      );
      expect(handled).toBe(true);

      resolveFirst({
        oldBlob: "o1",
        newBlob: "n1",
        oldOutline: null,
        newOutline: null,
        changed: [],
        formattingOnlyRuns: [],
      });
      await pending;

      await waitFor(() => {
        expect(calls).toBe(2);
        expect(observer.getCurrentResult().data?.formattingOnlyRuns).toHaveLength(1);
      });
    } finally {
      unsub();
    }
  });
});
