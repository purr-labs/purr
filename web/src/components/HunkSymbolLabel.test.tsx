import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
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
import { handleMoveIndexUpdated, handleWhitespaceModeChanged } from "../lib/events.ts";
import { useUi } from "../store.ts";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { FileDiffBody, HunkHead, PaneWidthContext } from "./DiffPane.tsx";
import { FileSymbolsContext } from "./HunkSymbolLabel.tsx";

const sym = (
  kind: OutlineSymbol["kind"],
  name: string,
  startLine: number,
  endLine: number,
  children: OutlineSymbol[] = [],
): OutlineSymbol => ({
  id: `${startLine}:${kind}:${name}`,
  kind,
  name,
  startLine,
  endLine,
  headerEndLine: startLine,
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
    nextEpoch();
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

    const segs = label.querySelectorAll(".hunk-symbol-seg");
    expect(segs).toHaveLength(3);
    expect(segs[0]?.textContent).toBe("ReviewScheduler");
    expect(segs[0]?.classList.contains("muted")).toBe(false);
    expect(segs[1]?.textContent).toBe("pump");
    expect(segs[1]?.classList.contains("muted")).toBe(true);
    expect(segs[2]?.textContent).toBe("nextRunnable");
    expect(segs[2]?.classList.contains("muted")).toBe(false);
  });

  it("clips hunk headers on the cell in wrap mode and split mode while keeping nowrap unified cells unclipped for sticky .hunk-lead, and caps sibling leaves at 3 with '+k more'", () => {
    const diffCss = readFileSync(join(dirname(__filename), "..", "styles", "diff.css"), "utf-8");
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

    const labelRuleMatch = /\.hunk-symbol-label\s*\{([^}]*)\}/.exec(diffCss);
    expect(labelRuleMatch?.[1]).toMatch(/display:\s*inline/);
    expect(labelRuleMatch?.[1]).not.toMatch(/overflow:\s*hidden/);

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
  });

  it("quotes describe/it test titles, folds outer ancestors into the … crumb menu in a narrow pane, and jumps on click", async () => {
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
    expect(item1.classList.contains("content-path")).toBe(true);
    expect(screen.getByText(":6")).toBeTruthy();
    const item2 = screen.getByText('"retries"');
    expect(item2.classList.contains("content-path")).toBe(true);
    expect(screen.getByText(":7")).toBeTruthy();

    // Clicking an ancestor jumps to its startLine
    fireEvent.click(item1);
    expect(useUi.getState().focusLine).toBe("RIGHT:6");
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
          owner: fixtureRef.owner,
          repo: fixtureRef.repo,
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
});
