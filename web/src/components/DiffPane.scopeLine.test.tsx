import type { BlockKind, CodeBlock, DiffFile, DiffLine, Side } from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
let blocksGate: Promise<void> | null;
let highlights: Map<string, Set<AbstractRange>>;
/** The text nodes the bracket highlights are in. */
const brackets = (): (string | null)[] =>
  [...(highlights.get("purr-scope") ?? [])].map((range) => range.startContainer.textContent);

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
        return json({ blob, language: "typescript", lines: old ? OLD : NEW });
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
const blocksIn = async (count = 2): Promise<void> => {
  await waitFor(() => expect(blockRequests()).toHaveLength(count));
  // Past the deferred render that hands the blocks to the rows.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

const IF_ROWS = ["2|2", "3|", "|3", "|4", "4|5"];
const ALL_ROWS = ["1|1", ...IF_ROWS, "5|6"];

beforeEach(() => {
  requested = [];
  blocksGate = null;
  answers = { LEFT: OLD_BLOCKS, RIGHT: NEW_BLOCKS };
  highlights = new Map();
  vi.stubGlobal("Highlight", Set);
  vi.stubGlobal("CSS", { highlights });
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
    expect(brackets()).toEqual(["  if (x) {", "  }"]);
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
    expect(marked()).toEqual(["2|2:RIGHT", "3|3:RIGHT", "|4:RIGHT", "4|5:RIGHT"]);
    point(cell("LEFT:3"));
    expect(marked()).toEqual(["1|1:LEFT", "2|2:LEFT", "3|3:LEFT", "4|5:LEFT", "5|6:LEFT"]);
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
    await blocksIn(1);
    point(cell("RIGHT:3"));
    expect(marked()).toEqual(["|2", "|3", "|4", "|5"]);
  });

  it("draws a line and no brackets for a block without them", async () => {
    answers.RIGHT = [block("function", 1, 6, null), block("if", 2, 5, 0)];
    show("unified", [fileAt("src/a.py")]);
    await blocksIn();
    point(cell("RIGHT:3", "src/a.py"));
    expect(marked()).toEqual(IF_ROWS);
    expect(brackets()).toEqual([]);
  });

  it("marks only the file pointed at in a folder", async () => {
    show("unified", [fileAt("src/a.ts"), fileAt("src/b.ts")], "");
    await waitFor(() => expect(document.querySelectorAll("table[data-path]")).toHaveLength(2));
    await blocksIn(4);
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
    expect(brackets()).toContain("{");
    act(() => useUi.setState({ view: "split" }));
    expect(marked()).toEqual(["2|2:RIGHT", "3|3:RIGHT", "|4:RIGHT", "4|5:RIGHT"]);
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
    show("unified", undefined, null, { showCurrentBlock: false });
    await waitFor(() =>
      expect(requested.filter((url) => url.includes("/highlight?"))).toHaveLength(2),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(blockRequests()).toEqual([]);
    act(() => setShowCurrentBlock(true));
    await blocksIn();
  });
});

describe("the scope line's styles", () => {
  // jsdom computes no cascade, so pin the source.
  const css = readFileSync(join(dirname(__filename), "../styles/diff-canvas.css"), "utf8");

  it("are a background, which changes no layout, over the row's own", () => {
    const at = css.indexOf("table.diff-table td.code[data-code-cell][data-scope-line] {");
    expect(at).toBeGreaterThan(-1);
    const rule = css.slice(at, css.indexOf("}", at));
    expect(rule).toMatch(/background-image:[^;]*var\(--text-muted\)[^;]*var\(--row-wash, none\)/);
    expect(rule).toMatch(/background-size:\s*1px 100%,\s*auto;/);
    expect(rule).not.toMatch(/padding|border|margin|width|background:|!important/);
  });

  it("mark the brackets in a neutral colour", () => {
    expect(css).toMatch(
      /::highlight\(purr-scope\) \{\s*background-color: color-mix\(in srgb, var\(--text\) 22%, transparent\);\s*\}/,
    );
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
    expect(screen.getByText("Draw a line down the block you point at")).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(useUi.getState().showCurrentBlock).toBe(false);
    expect(readGlobal().showCurrentBlock).toBe(false);
  });
});
