import type {
  BlockKind,
  BlocksPayload,
  CodeBlock,
  DiffFile,
  DiffLine,
  Side,
} from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { builtBlockTable } from "../lib/blockTable.ts";
import { COMMIT_MAIN_PANEL_ID } from "../lib/findSources.ts";
import { resetGestureTrackingForTests } from "../lib/gesture.ts";
import { readGlobal, resetUiState } from "../lib/uiState.ts";
import { diffKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { openExclusiveModal, setShowCurrentBlock, useUi, type UiState } from "../store.ts";
import {
  diffAt,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { fakeLayout, type FakeLayout } from "../test/scopeBrackets.ts";
import { CommitViewer } from "./CommitViewer.tsx";
import { DiffPane } from "./DiffPane.tsx";
import { SettingsModal } from "./SettingsModal.tsx";

const OLD = ["function a() {", "  if (x) {", "    gone();", "  }", "}"];
const NEW = ["function a() {", "  if (x) {", "    fresh();", "    more();", "  }", "}"];

const line = (
  type: DiffLine["type"],
  oldNumber: number | null,
  newNumber: number | null,
): DiffLine => ({
  type,
  oldNumber,
  newNumber,
  text: newNumber === null ? OLD[oldNumber! - 1]! : NEW[newNumber - 1]!,
});

const fileAt = (path: string, over: Partial<DiffFile> = {}): DiffFile => ({
  oldPath: path,
  path,
  displayPath: path,
  oldBlob: "old-blob",
  newBlob: "new-blob",
  status: "modified",
  binary: false,
  additions: 2,
  deletions: 1,
  hunks: [
    {
      header: "@@ -1,5 +1,6 @@",
      oldStart: 1,
      newStart: 1,
      lines: [
        line("context", 1, 1),
        line("context", 2, 2),
        line("del", 3, null),
        line("add", null, 3),
        line("add", null, 4),
        line("context", 4, 5),
        line("context", 5, 6),
      ],
    },
  ],
  ...over,
});

const block = (
  kind: BlockKind,
  start: number,
  close: number,
  parent: number | null,
  marks?: [number, number],
): CodeBlock => ({
  kind,
  start: { line: start, column: 0 },
  openerEnd: { line: start, column: 1 },
  close,
  parent,
  ...(marks && {
    marks: [
      { line: start, column: marks[0], length: 1 },
      { line: close, column: marks[1], length: 1 },
    ],
  }),
});
// The sides differ, so that which one was used shows: the old one has no `if`.
const OLD_BLOCKS = [block("function", 1, 5, null, [13, 0])];
const NEW_BLOCKS = [block("function", 1, 6, null, [13, 0]), block("if", 2, 5, 0, [9, 2])];

let requested: string[];
let answers: Record<Side, CodeBlock[]>;
let sources: Record<Side, readonly string[]>;
let blocksGate: Promise<void> | null;
let layout: FakeLayout;
const brackets = (): string[] => layout.brackets();

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

const stubFetch = (others: (url: string) => unknown = () => ({})): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      const rev = new URL(url, "http://localhost").searchParams.get("rev") ?? "";
      const old = rev.startsWith("base") || rev.startsWith("parent");
      const blob = old ? "old-blob" : "new-blob";
      if (url.includes("/highlight?")) {
        return json({
          blob,
          language: "typescript",
          lines: (old ? sources.LEFT : sources.RIGHT).map((text) => `<b>${text}</b>`),
        });
      }
      if (url.includes("/blocks?")) {
        await blocksGate;
        return json({
          blob,
          language: "typescript",
          blocks: old ? answers.LEFT : answers.RIGHT,
        });
      }
      return json(others(url));
    }),
  );
};
const hasBlocks = (data: unknown): boolean =>
  typeof data === "object" && data !== null && "blocks" in data;
const blockRequests = (): string[] => requested.filter((url) => url.includes("/blocks?"));

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const show = (
  view: UiState["view"],
  files = [fileAt("src/a.ts")],
  dir: string | null = null,
  ui: Partial<UiState> = {},
) => {
  const path = files[0]!.displayPath!;
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path,
    dir,
    view,
    hideWhitespace: false,
    booted: true,
    panels: { active: "main", panels: [{ id: "main", path, dir }] },
    ...ui,
  });
  queryClient.setQueryData(
    sessionKey(fixtureRef),
    makeSession({
      headFiles: files.map((file) => makeFile(file.displayPath!, { additions: 2, deletions: 1 })),
    }),
  );
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  for (const file of files) {
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", file.displayPath!, 3, false),
      diffAt(queryClient, "head", {
        files: [file],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );
  }
  return render(<DiffPane panelId="main" />, { wrapper });
};

const root = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;
const cell = (key: string, path = "src/a.ts"): HTMLElement => {
  const side = key.startsWith("LEFT") ? "LEFT" : "RIGHT";
  const row = document.querySelector(
    `table[data-path="${path}"] tr[data-${side.toLowerCase()}-key="${key}"]`,
  )!;
  return (
    row.querySelector<HTMLElement>(`[data-code-cell][data-side="${side}"]`) ??
    row.querySelector<HTMLElement>("[data-code-cell]")!
  );
};
const marked = (): string[] =>
  [...document.querySelectorAll<HTMLElement>("[data-scope-line]")].map((marks) => {
    const { leftKey, rightKey } = marks.closest("tr")!.dataset;
    return `${leftKey?.slice(5) ?? ""}|${rightKey?.slice(6) ?? ""}${marks.dataset.side ? `:${marks.dataset.side}` : ""}`;
  });
let x = 0;
/** Moves the pointer there: each time to another place, as a real one would be. */
const point = (target: Element): void => {
  x += 1;
  fireEvent.pointerOver(target, { clientX: x, clientY: 5 });
};
/** Waits until the rows at `keys` have their blocks: pointing at one draws a line. */
const blocksIn = async (keys = ["LEFT:3", "RIGHT:3"], path = "src/a.ts"): Promise<void> => {
  for (const key of keys) {
    await waitFor(() => {
      point(cell(key, path));
      expect(marked()).not.toEqual([]);
    });
    fireEvent.pointerLeave(root());
  }
};

const IF_ROWS = ["3|", "|3", "|4"];
const ALL_ROWS = ["2|2", ...IF_ROWS, "4|5"];

beforeEach(() => {
  requested = [];
  blocksGate = null;
  answers = { LEFT: OLD_BLOCKS, RIGHT: NEW_BLOCKS };
  sources = { LEFT: OLD, RIGHT: NEW };
  layout = fakeLayout();
  stubFetch();
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  resetGestureTrackingForTests();
  resetUiState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the scope line in the diff", () => {
  it("marks the block of the line pointed at in unified, with its brackets", async () => {
    show("unified");
    await blocksIn();
    point(cell("RIGHT:3"));
    expect(marked()).toEqual(IF_ROWS);
    expect(cell("RIGHT:3").style.getPropertyValue("--scope-col")).toBe("3");
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:5 }"]);
    fireEvent.pointerLeave(root());
    expect(marked()).toEqual([]);
    expect(brackets()).toEqual([]);
  });

  it("uses the old side's blocks for a deleted line in unified", async () => {
    show("unified");
    await blocksIn();
    point(cell("LEFT:3"));
    expect(marked()).toEqual(ALL_ROWS);
  });

  it("marks only the side pointed at in split", async () => {
    show("split");
    await blocksIn();
    point(cell("RIGHT:4"));
    expect(marked()).toEqual(["3|3:RIGHT", "|4:RIGHT"]);
    // On past the blank beside the line only the new side has.
    point(cell("LEFT:3"));
    expect(marked()).toEqual(["2|2:LEFT", "3|3:LEFT", "|4:LEFT", "4|5:LEFT"]);
  });

  it.each([
    ["deleted", "RIGHT", "unified"],
    ["deleted", "RIGHT", "split"],
    ["added", "LEFT", "split"],
  ] as const)(
    "is there above a long run of %s lines: %s, %s",
    async (_, side, view) => {
      // Twenty lines, 120 of one side alone, and twenty more.
      const text = (n: number): string => (n === 3 ? "  if (x) {" : n === 10 ? "  }" : "    go();");
      const short = Array.from({ length: 40 }, (_line, i) => text(i + 1));
      const long = Array.from({ length: 160 }, (_line, i) => text(i + 1));
      sources = side === "RIGHT" ? { LEFT: long, RIGHT: short } : { LEFT: short, RIGHT: long };
      answers = { LEFT: [], RIGHT: [], [side]: [block("if", 3, 10, null, [9, 2])] };
      const lines = long.map((words, i): DiffLine => {
        const inShort = i < 20 ? i + 1 : i < 140 ? null : i - 119;
        return side === "RIGHT"
          ? { type: inShort ? "context" : "del", oldNumber: i + 1, newNumber: inShort, text: words }
          : {
              type: inShort ? "context" : "add",
              oldNumber: inShort,
              newNumber: i + 1,
              text: words,
            };
      });
      const hunk = { header: "@@ -1 +1 @@", oldStart: 1, newStart: 1, lines };
      show(view, [fileAt("src/a.ts", { hunks: [hunk] })]);
      const suffix = view === "split" ? `:${side}` : "";
      const expected = [4, 5, 6, 7, 8, 9].map((n) => `${n}|${n}${suffix}`);
      // Longer than usual: 160 rows take a while to render on a busy machine.
      await waitFor(
        () => {
          point(cell(`${side}:5`));
          expect(marked()).toEqual(expected);
        },
        { timeout: 10_000 },
      );
      expect(brackets()).toHaveLength(2);
      // New HTML in the block: the line pointed at is looked for again.
      await act(async () => {
        cell(`${side}:6`).querySelector(".code-body")!.append(document.createElement("i"));
      });
      expect(marked()).toEqual(expected);
    },
    20_000,
  );

  it("has the cells the styles are written for", async () => {
    for (const view of ["unified", "split"] as const) {
      const { unmount } = show(view);
      await blocksIn();
      const code = cell("RIGHT:3");
      expect(code.matches("table.diff-table td.code[data-code-cell]")).toBe(true);
      expect(code.closest("table")!.classList.contains("split")).toBe(view === "split");
      // The code is one span beside the marker and the chips, so what is laid over its marks can
      // be a group of its own.
      expect(code.children).toHaveLength(1);
      const body = code.firstElementChild!;
      expect(body.matches("div.code-body")).toBe(true);
      const spans = [...body.children].map((child) => child.className);
      expect(spans).toEqual(view === "split" ? [""] : ["marker", ""]);
      expect(body.lastElementChild!.textContent).toBe(NEW[2]);
      unmount();
    }
    show("split");
    await blocksIn();
    const blank = document.querySelector("tr[data-right-key='RIGHT:4'] [data-blank-cell]")!;
    expect(blank.matches("td.code[data-side='LEFT']")).toBe(true);
    expect(blank.children).toHaveLength(0);
  });

  it("goes back to the focused line over a blank cell", async () => {
    show("split");
    await blocksIn();
    point(cell("RIGHT:4"));
    expect(marked()).toEqual(["3|3:RIGHT", "|4:RIGHT"]);
    const row = cell("RIGHT:4").closest("tr")!;
    point(row.querySelector("[data-blank-cell]")!);
    expect(marked()).toEqual([]);
    act(() => useUi.setState({ focusLine: "RIGHT:1" }));
    point(cell("RIGHT:4"));
    point(row.querySelector('td[data-side="LEFT"]')!);
    expect(marked()).toEqual(["2|2:RIGHT", "3|3:RIGHT", "|4:RIGHT", "4|5:RIGHT"]);
  });

  it("builds the blocks' tables when they arrive, not when a line is pointed at", async () => {
    show("unified");
    const arrived = () =>
      queryClient
        .getQueriesData<BlocksPayload | null>({ predicate: ({ state }) => hasBlocks(state.data) })
        .flatMap(([, data]) => (data?.blocks ? [data.blocks] : []));
    await waitFor(() => expect(arrived()).toHaveLength(2));
    await waitFor(() => expect(arrived().every((blocks) => builtBlockTable(blocks))).toBe(true));
  });

  it("works in one column, for an added file", async () => {
    const lines = NEW.map((_, i) => line("add", null, i + 1));
    const added = fileAt("src/a.ts", {
      status: "added",
      oldPath: null,
      oldBlob: null,
      hunks: [{ header: "@@ -0,0 +1,6 @@", oldStart: 0, newStart: 1, lines }],
    });
    show("split", [added]);
    await blocksIn(["RIGHT:3"]);
    point(cell("RIGHT:3"));
    expect(marked()).toEqual(["|3", "|4"]);
  });

  it("draws a line and no brackets for a block without them", async () => {
    answers.RIGHT = [block("function", 1, 6, null), block("if", 2, 5, 0)];
    show("unified", [fileAt("src/a.py")]);
    await blocksIn(undefined, "src/a.py");
    point(cell("RIGHT:3", "src/a.py"));
    expect(marked()).toEqual([...IF_ROWS, "4|5"]);
    expect(brackets()).toEqual([]);
  });

  it("marks only the file pointed at in a folder", async () => {
    show("unified", [fileAt("src/a.ts"), fileAt("src/b.ts")], "");
    await waitFor(() => expect(document.querySelectorAll("table[data-path]")).toHaveLength(2));
    await blocksIn(undefined, "src/b.ts");
    point(cell("RIGHT:3", "src/b.ts"));
    expect(marked()).toEqual(IF_ROWS);
    expect(document.querySelectorAll('table[data-path="src/a.ts"] [data-scope-line]')).toHaveLength(
      0,
    );
  });

  it("works in a commit tab", async () => {
    const commit = { repoPath: "octo/purr", oid: "commit-oid" };
    stubFetch((url) =>
      url.includes("/diff")
        ? {
            revs: { left: "parent-oid", right: commit.oid },
            whitespaceOnly: false,
            files: [fileAt("src/a.ts")],
          }
        : {
            owner: "octo",
            repo: "purr",
            oid: commit.oid,
            short: "commit",
            subject: "s",
            body: "",
            author: "A",
            authorTime: "2026-09-10T12:00:00Z",
            parents: ["parent-oid"],
            parent: null,
            files: [{ ...makeFile("src/a.ts"), blob: "new-blob" }],
            churn: {
              handwritten: { additions: 2, deletions: 1 },
              generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
              suffixes: [],
            },
          },
    );
    resetUi({ pr: null, view: "unified", activeCommit: { ...commit, tab: "commit" } });
    renderWithData(<CommitViewer commit={commit} />);
    await waitFor(() => expect(document.querySelector("table[data-path]")).not.toBeNull());
    await blocksIn();
    expect(root().dataset.panelId).toBe(COMMIT_MAIN_PANEL_ID);
    point(cell("RIGHT:3"));
    expect(marked()).toEqual(IF_ROWS);
    fireEvent.pointerLeave(root());
    act(() => useUi.setState({ focusLine: "RIGHT:1" }));
    expect(marked()).toEqual(ALL_ROWS);
  });

  it("paints the line already pointed at when its blocks arrive late", async () => {
    let open = (): void => undefined;
    blocksGate = new Promise((resolve) => {
      open = resolve;
    });
    show("unified");
    await waitFor(() => expect(blockRequests()).toHaveLength(2));
    point(cell("RIGHT:3"));
    expect(marked()).toEqual([]);
    open();
    await waitFor(() => expect(marked()).toEqual(IF_ROWS));
  });

  it("paints the focused line's block in a second pane whose blocks arrive with the first's", async () => {
    let open = (): void => undefined;
    blocksGate = new Promise((resolve) => {
      open = resolve;
    });
    // One side only, so that nothing arrives after it and repaints.
    const lines = NEW.map((_, i) => line("add", null, i + 1));
    const added = fileAt("src/a.ts", {
      status: "added",
      oldPath: null,
      oldBlob: null,
      hunks: [{ header: "@@ -0,0 +1,6 @@", oldStart: 0, newStart: 1, lines }],
    });
    const pane = { path: "src/a.ts", dir: null };
    show("unified", [added], null, {
      panels: {
        active: "second",
        panels: [
          { id: "main", ...pane },
          { id: "second", ...pane },
        ],
      },
      focusLine: "RIGHT:3",
    }).rerender(
      <>
        <DiffPane panelId="main" />
        <DiffPane panelId="second" />
      </>,
    );
    const paneOf = (id: string): HTMLElement =>
      document.querySelector<HTMLElement>(`[data-diff-root][data-panel-id="${id}"]`)!;
    await waitFor(() => {
      expect(blockRequests()).toHaveLength(1);
      expect(paneOf("second").querySelectorAll("[data-code-cell]")).toHaveLength(NEW.length);
    });
    open();
    await waitFor(() =>
      expect(paneOf("second").querySelectorAll("[data-scope-line]")).toHaveLength(2),
    );
    expect(paneOf("main").querySelectorAll("[data-scope-line]")).toHaveLength(0);
  });

  it("follows the focused line, whatever is under a mouse left resting", async () => {
    show("unified");
    await blocksIn();
    const resting = { clientX: 700, clientY: 50 };
    fireEvent.pointerOver(cell("RIGHT:3"), resting);
    expect(marked()).toEqual(IF_ROWS);
    act(() => useUi.setState({ focusLine: "RIGHT:1" }));
    expect(marked()).toEqual(ALL_ROWS);
    // Rows sliding under it tell of another row, at the same place.
    fireEvent.pointerOver(cell("RIGHT:4"), resting);
    expect(marked()).toEqual(ALL_ROWS);
    fireEvent.pointerOver(cell("RIGHT:4"), { clientX: 701, clientY: 50 });
    expect(marked()).toEqual(IF_ROWS);
    fireEvent.pointerLeave(root());
    expect(marked()).toEqual(ALL_ROWS);
  });

  it("gives the pointer control again when it moves within the element it was resting on", async () => {
    show("unified");
    await blocksIn();
    fireEvent.pointerOver(cell("RIGHT:3"), { clientX: 700, clientY: 50 });
    act(() => useUi.setState({ focusLine: "RIGHT:1" }));
    fireEvent.pointerMove(cell("RIGHT:3"), { clientX: 700, clientY: 50 });
    expect(marked()).toEqual(ALL_ROWS);
    fireEvent.pointerMove(cell("RIGHT:3"), { clientX: 702, clientY: 50 });
    expect(marked()).toEqual(IF_ROWS);
  });

  it.each([
    ["stays on the focused line when a scroll passes under a resting mouse", 700, ALL_ROWS],
    ["goes to the pointer when it really moved during a scroll", 710, IF_ROWS],
  ])("%s", async (_name, clientX, expected) => {
    show("unified");
    await blocksIn();
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => cell("RIGHT:4"),
    });
    try {
      fireEvent.pointerOver(cell("RIGHT:3"), { clientX: 700, clientY: 50 });
      act(() => useUi.setState({ focusLine: "RIGHT:1" }));
      fireEvent.scroll(root());
      fireEvent.pointerOver(cell("RIGHT:4"), { clientX, clientY: 50 });
      expect(marked()).toEqual(ALL_ROWS);
      fireEvent(window, new Event("scrollend"));
      expect(marked()).toEqual(expected);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  });

  it("holds its block during a scroll, then takes the line under the pointer", async () => {
    show("unified");
    await blocksIn();
    const under = vi.fn<Document["elementFromPoint"]>(() => cell("RIGHT:6"));
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: under });
    try {
      point(cell("RIGHT:3"));
      fireEvent.pointerMove(cell("RIGHT:3"), { clientX: 640, clientY: 33 });
      fireEvent.scroll(root());
      point(cell("RIGHT:1"));
      fireEvent.scroll(root());
      expect(marked()).toEqual(IF_ROWS);
      expect(under).not.toHaveBeenCalled();
      fireEvent(window, new Event("scrollend"));
      expect(under).toHaveBeenCalledTimes(1);
      expect(marked()).toEqual(ALL_ROWS);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  });

  it("paints rows whose HTML is replaced, and those that come with another view", async () => {
    show("unified");
    await blocksIn();
    point(cell("RIGHT:3"));
    const opener = cell("RIGHT:2").querySelector("[data-code-cell] span:last-child, span + span")!;
    await act(async () => {
      opener.innerHTML = "  <b>if</b> (x) <i>{</i>";
    });
    expect(brackets()).toEqual(["RIGHT:2 {", "RIGHT:5 }"]);
    act(() => useUi.setState({ view: "split" }));
    expect(marked()).toEqual(["3|3:RIGHT", "|4:RIGHT"]);
  });

  it("clears at once when turned off, and is back when turned on", async () => {
    show("unified");
    await blocksIn();
    point(cell("RIGHT:3"));
    expect(marked()).toEqual(IF_ROWS);
    act(() => setShowCurrentBlock(false));
    expect(marked()).toEqual([]);
    expect(brackets()).toEqual([]);
    point(cell("RIGHT:4"));
    expect(marked()).toEqual([]);
    act(() => setShowCurrentBlock(true));
    point(cell("RIGHT:4"));
    expect(marked()).toEqual(IF_ROWS);
  });

  it("leaves no brackets marked when the pane closes", async () => {
    const { unmount } = show("unified");
    await blocksIn();
    point(cell("RIGHT:3"));
    expect(brackets()).toHaveLength(2);
    unmount();
    expect(brackets()).toEqual([]);
  });

  it("asks for no blocks while off", async () => {
    show("unified", undefined, null, { showCurrentBlock: false, pinOpeningLines: false });
    // Blocks are asked for by the render that shows a side's highlighting.
    await waitFor(() => {
      expect(cell("LEFT:3").querySelector("b")).not.toBeNull();
      expect(cell("RIGHT:3").querySelector("b")).not.toBeNull();
    });
    await act(async () => {});
    expect(blockRequests()).toEqual([]);
    act(() => setShowCurrentBlock(true));
    await blocksIn();
  });
});

describe("the scope line's styles", () => {
  // jsdom computes no cascade, so pin the source.
  const css = readFileSync(join(dirname(__filename), "../styles/diff-canvas.css"), "utf8");

  it("are a background, which changes no layout, over the row's own", () => {
    const at = css.indexOf(
      "td.code:is([data-code-cell], [data-blank-cell]):is([data-scope-line], [data-scope-bracket]) {",
    );
    expect(at).toBeGreaterThan(-1);
    const rule = css.slice(at, css.indexOf("}", at));
    expect(rule).toMatch(/background-image:\s*var\(--scope-image\),\s*var\(--row-wash, none\);/);
    expect(rule).toMatch(/background-size:\s*var\(--scope-size\),\s*auto;/);
    expect(rule).not.toMatch(/padding|border|margin|width|background:|!important/);
  });

  it("leave out the draft wash where the row's own colour covers it", () => {
    for (const selector of [
      "table.diff-table tr.range-selected td.code,",
      "tr.symbol-fold-row:not(.range-selected) td.code,",
    ]) {
      const from = css.indexOf(selector);
      expect(css.slice(from, css.indexOf("}", from))).toMatch(/--row-wash: none;/);
    }
  });

  it("mark the brackets in a neutral colour", () => {
    expect(css).toMatch(/--scope-ink: color-mix\(in srgb, var\(--text\) 22%, transparent\);/);
  });
});

describe("the Show the current block setting", () => {
  it("is on by default, says what it does, and is kept", () => {
    expect(useUi.getInitialState().showCurrentBlock).toBe(true);
    resetUi();
    render(<SettingsModal />, { wrapper });
    act(() => openExclusiveModal("settings"));
    const toggle = screen.getByRole("button", { name: "Show the current block" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Draw a line down the block you point at.")).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(useUi.getState().showCurrentBlock).toBe(false);
    expect(readGlobal().showCurrentBlock).toBe(false);
  });
});
