import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { diffKey, fileBlameKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import * as largeDiff from "../lib/largeDiff.ts";
import { useUi } from "../store.ts";
import { emptyNotes, emptyReview, fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { DiffPane } from "./DiffPane.tsx";

const ROWS = 200;

const diff = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
      displayPath: "src/widget.ts",
      status: "modified",
      binary: false,
      additions: ROWS,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: Array.from({ length: ROWS }, (_, i) => ({
            type: "add",
            oldNumber: null,
            newNumber: i + 1,
            text: `line ${i + 1}`,
          })),
        },
      ],
    },
  ],
};

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const frame = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  });

/** Replaces the diff and lets the query cache's batched notification land. */
const setDiff = (data: unknown): Promise<void> =>
  act(async () => {
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), data);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

describe.each(["unified", "split"] as const)("the hover strip (%s)", (view) => {
  beforeEach(() => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true, view });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diff);
  });
  afterEach(() => cleanup());

  it("no row renders line actions until one is hovered, then exactly one strip does", async () => {
    render(<DiffPane />, { wrapper });
    expect(document.querySelectorAll("tr[data-right-key]").length).toBeGreaterThanOrEqual(ROWS / 2);
    expect(document.querySelectorAll(".line-actions")).toHaveLength(0);
    expect(document.querySelectorAll(".comment-button, .blame-button")).toHaveLength(0);
    const host = document.querySelector<HTMLElement>('[data-action-host][data-action-line="12"]')!;
    fireEvent.pointerOver(host);
    await frame();
    expect(document.querySelectorAll(".line-actions")).toHaveLength(1);
    expect(host.querySelector(".line-actions")).toBeTruthy();
    const next = document.querySelector<HTMLElement>('[data-action-host][data-action-line="13"]')!;
    fireEvent.pointerOver(next);
    await frame();
    expect(document.querySelectorAll(".line-actions")).toHaveLength(1);
    expect(next.querySelector(".line-actions")).toBeTruthy();
  });

  // As on main (and GitHub): hovering anywhere on a line offers its
  // actions, not only over its line numbers.
  it("hovering a line's code shows that line's strip", async () => {
    render(<DiffPane />, { wrapper });
    const row = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:12"]')!;
    const code = [...row.querySelectorAll<HTMLElement>("td.code")].at(-1)!;
    fireEvent.pointerOver(code.firstElementChild ?? code);
    await frame();
    const host = row.querySelector<HTMLElement>('[data-action-host][data-action-line="12"]')!;
    expect(document.querySelectorAll(".line-actions")).toHaveLength(1);
    expect(host.querySelector(".line-actions")).toBeTruthy();
  });

  it("does not move while the pane is scrolling", async () => {
    render(<DiffPane />, { wrapper });
    const host = document.querySelector<HTMLElement>('[data-action-host][data-action-line="12"]')!;
    fireEvent.pointerOver(host);
    await frame();
    const pane = document.querySelector<HTMLElement>(".diff")!;
    fireEvent.scroll(pane);
    const next = document.querySelector<HTMLElement>('[data-action-host][data-action-line="40"]')!;
    fireEvent.pointerOver(next);
    await frame();
    expect(host.querySelector(".line-actions")).toBeTruthy();
    expect(next.querySelector(".line-actions")).toBeNull();
  });

  it("survives its host row being re-rendered with another line number, or none", async () => {
    // Rows are index-keyed inside span-keyed chunks: a refetched diff whose
    // chunk keeps its span hands the SAME mounted row a different number.
    const renumbered = (at: number, number: number | null) => ({
      ...diff,
      files: [
        {
          ...diff.files[0]!,
          hunks: [
            {
              ...diff.files[0]!.hunks[0]!,
              lines: diff.files[0]!.hunks[0]!.lines.map((line, index) =>
                index === at ? { ...line, newNumber: number } : line,
              ),
            },
          ],
        },
      ],
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<DiffPane />, { wrapper });
    const host = document.querySelector<HTMLElement>('[data-action-host][data-action-line="12"]')!;
    fireEvent.pointerOver(host);
    await frame();
    expect(host.querySelector(".line-actions")).toBeTruthy();
    await setDiff(renumbered(11, 13));
    expect(host.isConnected).toBe(true);
    expect(host.dataset.actionLine).toBe("13");
    // The strip follows its host's new line.
    fireEvent.click(host.querySelector<HTMLButtonElement>(".comment-button")!);
    expect(useUi.getState().composer).toMatchObject({ line: 13 });
    act(() => useUi.setState({ composer: null }));
    await setDiff(renumbered(11, null));
    await setDiff(renumbered(11, 12));
    const next = document.querySelector<HTMLElement>('[data-action-host][data-action-line="20"]')!;
    fireEvent.pointerOver(next);
    await frame();
    expect(document.querySelectorAll(".line-actions")).toHaveLength(1);
    expect(next.querySelector(".line-actions")).toBeTruthy();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("drops the strip when its host row unmounts", async () => {
    render(<DiffPane />, { wrapper });
    const host = document.querySelector<HTMLElement>('[data-action-host][data-action-line="12"]')!;
    fireEvent.pointerOver(host);
    await frame();
    expect(document.querySelectorAll(".line-actions")).toHaveLength(1);
    await setDiff({ ...diff, files: [{ ...diff.files[0]!, hunks: [] }] });
    expect(host.isConnected).toBe(false);
    // The strip lives in the detached row's DOM: nothing mounted may still point at it.
    expect(host.querySelector(".line-actions")).toBeNull();
  });

  it("a click on a blame-column cell opens the blame popover on that row", async () => {
    const session = makeSession();
    client.setQueryData(
      fileBlameKey(fixtureRef, session.snapshotId ?? "unbound", "src/widget.ts", session.head),
      {
        path: "src/widget.ts",
        rev: session.head,
        from: 1,
        to: ROWS,
        history: "full",
        lines: Array.from({ length: ROWS }, (_, i) => ({
          line: i + 1,
          oid: `oid${i % 3}`,
          short: `sh${i % 3}`,
          author: "octo",
          authorTime: "2026-01-01T00:00:00Z",
          summary: "a change",
        })),
      },
    );
    act(() => useUi.setState({ blameGutterOpen: true }));
    render(<DiffPane />, { wrapper });
    const hovered = document.querySelector<HTMLElement>(
      '[data-action-host][data-action-line="12"]',
    )!;
    fireEvent.pointerOver(hovered);
    await frame();
    const row = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:30"]')!;
    fireEvent.click(row.querySelector<HTMLElement>("td.blame-col:not(.empty)")!);
    await frame();
    const host = row.querySelector<HTMLElement>('[data-action-host][data-action-line="30"]')!;
    expect(host.querySelector(".blame-button[data-blame-open]")).toBeTruthy();
    expect(document.querySelectorAll(".line-actions")).toHaveLength(1);
    expect(document.querySelector("[data-blame-popover]")).toBeTruthy();
  });

  it("the comment button opens the composer on the hovered line", async () => {
    render(<DiffPane />, { wrapper });
    const host = document.querySelector<HTMLElement>('[data-action-host][data-action-line="12"]')!;
    fireEvent.pointerOver(host);
    await frame();
    fireEvent.click(host.querySelector<HTMLButtonElement>(".comment-button")!);
    expect(useUi.getState().composer).toMatchObject({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 12,
    });
  });
});

describe("a pane that fails to render", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows its error while the rest of the app stays up", () => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diff);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(largeDiff, "buildChunks").mockImplementation(() => {
      throw new Error("rows exploded");
    });
    render(
      <>
        <div data-testid="elsewhere">still here</div>
        <DiffPane />
      </>,
      { wrapper },
    );
    expect(document.querySelector(".diff [role='alert']")?.textContent).toContain("rows exploded");
    expect(document.querySelector("[data-testid='elsewhere']")?.textContent).toBe("still here");
  });
});

// A line blame is opened from one pane; a second pane showing the same file
// must not open its own popover on that line too.
describe("a line blame with two panes on one file", () => {
  afterEach(() => cleanup());

  it("opens its popover in the active pane only", async () => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      panels: {
        panels: [
          { id: "p1", path: "src/widget.ts", dir: null },
          { id: "p2", path: "src/widget.ts", dir: null },
        ],
        active: "p2",
      },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diff);
    render(
      <>
        <div data-testid="p1">
          <DiffPane panelId="p1" />
        </div>
        <div data-testid="p2">
          <DiffPane panelId="p2" />
        </div>
      </>,
      { wrapper },
    );
    act(() =>
      useUi.setState({
        blamePanelOpen: true,
        blameTarget: { path: "src/widget.ts", side: "RIGHT", line: 12 },
      }),
    );
    await frame();
    const open = [...document.querySelectorAll(".blame-button[data-blame-open]")];
    expect(open).toHaveLength(1);
    expect(open[0]!.closest("[data-testid]")?.getAttribute("data-testid")).toBe("p2");
  });
});

/** One head line's blame, by an author name the test can look for. */
const blame = (line: number, author: string) => ({
  line,
  oid: `oid-${author}`,
  short: `sh-${author}`,
  author,
  authorTime: "2026-01-01T00:00:00Z",
  summary: "a change",
});

// Each side of the blame gutter shows its own revision's blame, keyed by its
// own line numbers: the head's for RIGHT lines, the base's for LEFT (deleted)
// ones. An old line number is not a head one: looking it up in the head's
// blame showed another line's author and commit, and clicking it asked for
// blame under the wrong path and rev.
describe("the blame gutter", () => {
  afterEach(() => cleanup());

  const renderGutter = async (
    view: "unified" | "split",
    baseLines: ReturnType<typeof blame>[] | null,
  ): Promise<void> => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view,
    });
    const session = makeSession();
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          ...diff.files[0]!,
          additions: 1,
          deletions: 1,
          hunks: [
            {
              header: "",
              oldStart: 4,
              newStart: 6,
              lines: [
                { type: "del", oldNumber: 4, newNumber: null, text: "gone" },
                { type: "context", oldNumber: 5, newNumber: 7, text: "unchanged" },
                { type: "add", oldNumber: null, newNumber: 8, text: "fresh" },
              ],
            },
          ],
        },
      ],
    });
    client.setQueryData(
      fileBlameKey(fixtureRef, session.snapshotId ?? "unbound", "src/widget.ts", session.head),
      {
        path: "src/widget.ts",
        rev: session.head,
        from: 1,
        to: 8,
        history: "full",
        // Head lines 4 and 5 are other lines than the deleted old 4 and the context's old 5.
        lines: [blame(4, "head-four"), blame(5, "head-five"), blame(7, "ctx"), blame(8, "added")],
      },
    );
    if (baseLines) {
      client.setQueryData(
        fileBlameKey(fixtureRef, session.snapshotId ?? "unbound", "src/widget.ts", "base-sha"),
        {
          path: "src/widget.ts",
          rev: "base-sha",
          from: 1,
          to: 5,
          history: "full",
          lines: baseLines,
        },
      );
    }
    act(() => useUi.setState({ blameGutterOpen: true }));
    render(<DiffPane />, { wrapper });
    await frame();
  };

  it("shows head blame only on lines the head has, never by an old line number", async () => {
    await renderGutter("unified", null);
    const deleted = document.querySelector<HTMLElement>('tr[data-left-key="LEFT:4"]')!;
    expect(deleted.querySelector("td.blame-col")?.classList.contains("empty")).toBe(true);
    expect(deleted.textContent).not.toContain("head-four");
    expect(deleted.querySelector(".blame-gutter-stripe")).toBeNull();
    const context = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:7"]')!;
    expect(context.querySelector("td.blame-col")?.textContent).toContain("ctx");
    expect(context.querySelector('td.num[data-side="LEFT"] .blame-gutter-stripe')).toBeNull();
    expect(document.body.textContent).not.toContain("head-five");
  });

  it("shows a deleted line the base's blame, by its old line number (unified)", async () => {
    await renderGutter("unified", [blame(4, "base-four"), blame(5, "base-five")]);
    const deleted = document.querySelector<HTMLElement>('tr[data-left-key="LEFT:4"]')!;
    const cell = deleted.querySelector<HTMLElement>("td.blame-col")!;
    expect(cell.classList.contains("empty")).toBe(false);
    expect(cell.dataset.side).toBe("LEFT");
    expect(cell.textContent).toContain("base-four");
    expect(document.body.textContent).not.toContain("head-four");
    // A context row is RIGHT in unified: its one blame cell stays the head's.
    const context = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:7"]')!;
    expect(context.querySelector("td.blame-col")?.textContent).toContain("ctx");
    expect(document.body.textContent).not.toContain("base-five");
  });

  it("gives each split side its own blame column, at its own rev", async () => {
    await renderGutter("split", [blame(4, "base-four"), blame(5, "base-five")]);
    const leftCells = [
      ...document.querySelectorAll<HTMLElement>('td.blame-col[data-side="LEFT"]:not(.empty)'),
    ];
    const rightCells = [
      ...document.querySelectorAll<HTMLElement>('td.blame-col[data-side="RIGHT"]:not(.empty)'),
    ];
    expect(leftCells.map((cell) => cell.textContent)).toEqual([
      expect.stringContaining("base-four"),
      expect.stringContaining("base-five"),
    ]);
    expect(rightCells.map((cell) => cell.textContent)).toEqual([
      expect.stringContaining("ctx"),
      expect.stringContaining("added"),
    ]);
    // One <col> per column: blame, gutter, code on each side.
    const table = leftCells[0]!.closest("table")!;
    expect(table.querySelectorAll("colgroup > col")).toHaveLength(6);
  });
});
