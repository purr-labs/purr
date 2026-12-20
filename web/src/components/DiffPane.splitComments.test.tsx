// Split view renders each comment row's content in the half of the side it
// belongs to: a thread in the half of the side it was PLACED on (not GitHub's
// `thread.side` — a RIGHT thread can sit on a deleted row), and the composer
// and note form in their target side's half. Anything on the same split pair
// shares one row; a half with nothing in it is left empty, plain over a line
// and with the sunken placeholder fill over a side with no line. Unified view
// keeps full-width rows.

import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { ReviewThreadPayload, SessionPayload } from "@purr/api-types";

import { diffKey, marksKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  fixtureRef,
  linearCommits,
  makeComment,
  makeCommit,
  makeFile,
  makeMarks,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
  diffAt,
} from "../test/fixtures.tsx";
import { openNoteForm, useUi } from "../store.ts";
import { DiffPane, openComposer } from "./DiffPane.tsx";

const PATH = "src/widget.ts";

type Line = { type: string; oldNumber: number | null; newNumber: number | null; text: string };

const diffOf = (lines: Line[]) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      displayPath: PATH,
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 2,
      hunks: [{ header: "", oldStart: 1, newStart: 1, lines }],
    },
  ],
});

/**
 * Split rows: (L1,R1) context · (L2,R2) a changed pair · (L3,—) a lone
 * deletion · (L4,R3) context · (—,R4) a lone addition.
 */
const DIFF = diffOf([
  { type: "context", oldNumber: 1, newNumber: 1, text: "ctx-1" },
  { type: "del", oldNumber: 2, newNumber: null, text: "was-2" },
  { type: "del", oldNumber: 3, newNumber: null, text: "was-3" },
  { type: "add", oldNumber: null, newNumber: 2, text: "now-2" },
  { type: "context", oldNumber: 4, newNumber: 3, text: "ctx-4" },
  { type: "add", oldNumber: null, newNumber: 4, text: "now-4" },
]);

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderPane = (
  threads: ReviewThreadPayload[],
  options: {
    view?: "split" | "unified";
    scope?: string;
    diff?: unknown;
    session?: SessionPayload;
  } = {},
): void => {
  const scope = options.scope ?? "head";
  resetUi({ scope, path: PATH, hideWhitespace: true, booted: true, view: options.view ?? "split" });
  queryClient.setQueryData(
    sessionKey(fixtureRef),
    options.session ?? makeSession({ mode: "hidden" }),
  );
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads }));
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(
    marksKey(fixtureRef, "unbound", scope, "hidden"),
    makeMarks({}, { mode: "hidden" }),
  );
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", scope, PATH, 3, true),
    diffAt(queryClient, scope, options.diff ?? DIFF),
  );
  render(<DiffPane />, { wrapper });
};

const thread = (id: string, side: "LEFT" | "RIGHT", line: number, body = id): ReviewThreadPayload =>
  makeThread({
    id,
    side,
    line,
    originalLine: line,
    comments: [makeComment({ id: `${id}-c`, body })],
  });

/** The line row holding `key` (`LEFT:n` or `RIGHT:n`). */
const lineRow = (key: string): HTMLTableRowElement => {
  const attr = key.startsWith("LEFT") ? "data-left-key" : "data-right-key";
  const row = document.querySelector<HTMLTableRowElement>(`tr[${attr}="${key}"]`);
  if (!row) throw new Error(`no row ${key}`);
  return row;
};

/** Every comment row directly under a line row, in order. */
const commentRowsUnder = (key: string): HTMLTableRowElement[] => {
  const rows: HTMLTableRowElement[] = [];
  let next = lineRow(key).nextElementSibling;
  while (next instanceof HTMLTableRowElement && next.classList.contains("comment-row")) {
    rows.push(next);
    next = next.nextElementSibling;
  }
  return rows;
};

/** A row's cells without the move lane's, which split rows keep between the halves. */
const cellsOf = (row: HTMLTableRowElement): HTMLTableCellElement[] =>
  Array.from(row.querySelectorAll<HTMLTableCellElement>(":scope > td:not([data-move-lane])"));

const halves = (row: HTMLTableRowElement) =>
  cellsOf(row).map((cell) => ({
    side: cell.dataset.commentSide,
    span: cell.colSpan,
    empty: cell.classList.contains("comment-half-empty"),
    bare: cell.classList.contains("comment-half-empty-bare"),
    text: cell.textContent ?? "",
  }));

describe("split view comment rows sit in their side's half", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a LEFT thread fills the left half; the right half over a line is left plain", async () => {
    renderPane([thread("T_L", "LEFT", 2, "left says")]);
    await screen.findByText("left says");
    const rows = commentRowsUnder("LEFT:2");
    expect(rows).toHaveLength(1);
    const [left, right] = halves(rows[0]!);
    expect(left).toMatchObject({ side: "LEFT", span: 2, empty: false });
    expect(left!.text).toContain("left says");
    expect(right).toMatchObject({ side: "RIGHT", span: 2, empty: true, bare: false, text: "" });
  });

  it("a RIGHT thread fills the right half; the left half is left empty", async () => {
    renderPane([thread("T_R", "RIGHT", 2, "right says")]);
    await screen.findByText("right says");
    const [left, right] = halves(commentRowsUnder("RIGHT:2")[0]!);
    expect(left).toMatchObject({ side: "LEFT", empty: true, bare: false, text: "" });
    expect(right).toMatchObject({ side: "RIGHT", empty: false });
    expect(right!.text).toContain("right says");
  });

  it("an empty half over a side with no line takes the sunken placeholder fill", async () => {
    renderPane([thread("T_DEL", "LEFT", 3, "on a lone deletion")]);
    await screen.findByText("on a lone deletion");
    const [left, right] = halves(commentRowsUnder("LEFT:3")[0]!);
    expect(left!.empty).toBe(false);
    expect(right).toMatchObject({ empty: true, bare: true });

    cleanup();
    queryClient.clear();
    renderPane([thread("T_ADD", "RIGHT", 4, "on a lone addition")]);
    await screen.findByText("on a lone addition");
    const [leftOfAdd] = halves(commentRowsUnder("RIGHT:4")[0]!);
    expect(leftOfAdd).toMatchObject({ empty: true, bare: true });
  });

  it("threads on both sides of one pair share one row, each in its own half", async () => {
    renderPane([thread("T_L", "LEFT", 2, "left says"), thread("T_R", "RIGHT", 2, "right says")]);
    await screen.findByText("left says");
    const rows = commentRowsUnder("LEFT:2");
    expect(rows).toHaveLength(1);
    const [left, right] = halves(rows[0]!);
    expect(left!.text).toContain("left says");
    expect(left!.text).not.toContain("right says");
    expect(right!.text).toContain("right says");
    expect(right!.text).not.toContain("left says");
  });

  it("keeps each half's content wrappers direct children of the cell (the resize-handle elevation depends on it)", async () => {
    renderPane([thread("T_L", "LEFT", 2, "left says"), thread("T_R", "RIGHT", 2, "right says")]);
    await screen.findByText("left says");
    act(() => openComposer("RIGHT", 2));
    for (const cell of cellsOf(commentRowsUnder("RIGHT:2")[0]!)) {
      expect(cell.matches("[data-thread], [data-comment-card]")).toBe(false);
      expect(
        Array.from(cell.children).every((child) =>
          child.matches("[data-thread], [data-comment-card]"),
        ),
      ).toBe(true);
    }
  });

  it("the composer opens in its target side's half, above that side's threads", async () => {
    renderPane([thread("T_L", "LEFT", 2, "left says"), thread("T_R", "RIGHT", 2, "right says")]);
    await screen.findByText("left says");

    act(() => openComposer("LEFT", 2));
    let rows = commentRowsUnder("LEFT:2");
    expect(rows).toHaveLength(1);
    let [left, right] = cellsOf(rows[0]!);
    expect(left!.querySelector("textarea")).toBeTruthy();
    expect(right!.querySelector("textarea")).toBeNull();
    // Today's vertical order, within the half: composer, then threads.
    expect(
      Array.from(left!.children).map((child) =>
        child.hasAttribute("data-thread")
          ? "thread"
          : child.hasAttribute("data-comment-card") && child.getAttribute("data-draft") === "true"
            ? "comment-card draft"
            : child.className,
      ),
    ).toEqual(["comment-card draft", "thread"]);
    expect(rows[0]!.classList.contains("composer")).toBe(true);

    act(() => openComposer("RIGHT", 2));
    rows = commentRowsUnder("RIGHT:2");
    expect(rows).toHaveLength(1);
    [left, right] = cellsOf(rows[0]!);
    expect(left!.querySelector("textarea")).toBeNull();
    expect(right!.querySelector("textarea")).toBeTruthy();
  });

  it("a composer on one side and a thread on the other share one row", async () => {
    renderPane([thread("T_L", "LEFT", 2, "left says")]);
    await screen.findByText("left says");
    act(() => openComposer("RIGHT", 2));
    const rows = commentRowsUnder("RIGHT:2");
    expect(rows).toHaveLength(1);
    const [left, right] = halves(rows[0]!);
    expect(left!.text).toContain("left says");
    expect(right!.empty).toBe(false);
    expect(cellsOf(rows[0]!)[1]!.querySelector("textarea")).toBeTruthy();
  });

  it("the note form opens in its target side's half", async () => {
    renderPane([]);
    await waitFor(() => lineRow("LEFT:3"));
    act(() => openNoteForm("LEFT", 3));
    const [left, right] = halves(commentRowsUnder("LEFT:3")[0]!);
    expect(left!.empty).toBe(false);
    expect(left!.text).toContain("New note");
    expect(right).toMatchObject({ empty: true, bare: true });
  });

  it("with the blame gutter open, each half spans its own and the halves add up to a line row", async () => {
    renderPane([thread("T_R", "RIGHT", 2, "right says")]);
    await screen.findByText("right says");
    act(() => {
      useUi.setState({ blameGutterOpen: true });
    });
    const spans = cellsOf(commentRowsUnder("RIGHT:2")[0]!).map((cell) => cell.colSpan);
    expect(spans).toEqual([3, 3]);
    expect(spans[0]! + spans[1]!).toBe(cellsOf(lineRow("RIGHT:2")).length);
  });

  it("renders no comment row for a pair with nothing on it", async () => {
    renderPane([thread("T_R", "RIGHT", 2, "right says")]);
    await screen.findByText("right says");
    expect(commentRowsUnder("LEFT:1")).toEqual([]);
  });

  it("unified view keeps one full-width row per side", async () => {
    renderPane([thread("T_L", "LEFT", 2, "left says"), thread("T_R", "RIGHT", 2, "right says")], {
      view: "unified",
    });
    await screen.findByText("left says");
    for (const key of ["LEFT:2", "RIGHT:2"]) {
      const row = lineRow(key);
      const next = row.nextElementSibling;
      if (!(next instanceof HTMLTableRowElement)) throw new Error(`nothing under ${key}`);
      expect(next.classList.contains("comment-row")).toBe(true);
      // One content cell over the code column, after the gutters' and the move lane's own cells
      // (an arrow passing the row is drawn in its lane cell), together spanning the whole row.
      const all = Array.from(next.querySelectorAll<HTMLTableCellElement>(":scope > td"));
      const content = all.at(-1)!;
      expect(content.previousElementSibling?.hasAttribute("data-move-lane")).toBe(true);
      expect(content.textContent).not.toBe("");
      expect(all.slice(0, -1).every((cell) => cell.textContent === "")).toBe(true);
      expect(all.reduce((sum, cell) => sum + cell.colSpan, 0)).toBe(
        row.querySelectorAll(":scope > td").length,
      );
      expect(all.some((cell) => cell.dataset.commentSide !== undefined)).toBe(false);
    }
  });
});

/** The location label in each thread card's header, in document order. */
const threadLocations = (): string[] =>
  Array.from(document.querySelectorAll("[data-thread] [data-thread-location]")).map(
    (chip) => chip.textContent ?? "",
  );

describe("thread headers name the side and line the thread is placed on", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("labels single-line threads on either side, in both views", async () => {
    for (const view of ["split", "unified"] as const) {
      renderPane([thread("T_L", "LEFT", 3, "left says"), thread("T_R", "RIGHT", 4, "right says")], {
        view,
      });
      await screen.findByText("left says");
      expect(threadLocations().toSorted()).toEqual(["line L3", "line R4"]);
      cleanup();
      queryClient.clear();
    }
  });

  it("labels a multi-line thread with its placed range", async () => {
    renderPane([
      makeThread({ id: "T_RANGE", side: "RIGHT", startLine: 2, line: 4, originalLine: 4 }),
    ]);
    await waitFor(() => expect(threadLocations()).toEqual(["lines R2–R4"]));
  });
});

/* ------------------------------------ a RIGHT thread on a deleted row */

const C0 = "c0oid";
const C2 = "c2oid";

/** C0 adds line 6; C2 deletes it. A RIGHT thread written at C0 is on C2's LEFT side. */
const deleteSession = makeSession({
  base: "base-sha",
  head: "head-sha",
  mode: "hidden",
  commits: linearCommits(
    "base-sha",
    [C0, C2].map((oid) => ({
      oid,
      short: oid,
      author: "octocat",
      date: "2026-08-30",
      subject: oid,
      body: "",
      files: [makeFile(PATH, { blob: `blob-at-${oid}` })],
      reviewedCount: 0,
      fileCount: 1,
      mode: "shown" as const,
      checks: null,
      baseline: "exact" as const,
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    })),
  ),
  headFiles: [makeFile(PATH, { blob: "blob-at-head" })],
});

const C2_DIFF = diffOf([
  { type: "context", oldNumber: 5, newNumber: 5, text: "kept-5" },
  { type: "del", oldNumber: 6, newNumber: null, text: "only-at-c0" },
  { type: "add", oldNumber: null, newNumber: 6, text: "c2-line" },
]);

describe("split view: a RIGHT GitHub thread placed on a deleted row", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("lands in the LEFT half, where it was placed", async () => {
    // C0 → C2: line 6 is replaced, so it does not map across; it is C2's LEFT line.
    const c0ToC2 = {
      status: "mapped",
      hunks: [{ fromStart: 6, fromCount: 1, toStart: 6, toCount: 1 }],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeReview({ threads: [onDeleted] })),
          });
        }
        if (url.includes("/marks")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeMarks({}, { mode: "hidden" })),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(c0ToC2) });
      }),
    );
    const onDeleted = makeThread({
      id: "T_DEL",
      side: "RIGHT",
      line: 6,
      originalLine: 6,
      commit: C0,
      originalCommit: C0,
      comments: [makeComment({ id: "c", body: "why drop this?" })],
    });
    renderPane([onDeleted], { scope: C2, diff: C2_DIFF, session: deleteSession });
    await screen.findByText("why drop this?");
    const [left, right] = halves(commentRowsUnder("LEFT:6")[0]!);
    expect(left!.text).toContain("why drop this?");
    expect(right).toMatchObject({ empty: true, text: "" });
    // Labelled where it sits in this view, not by GitHub's side.
    expect(threadLocations()).toEqual(["line L6"]);
  });
});

// A push reaches the session before the file's diff refetches. Until the
// diff lands, the rows are the old head's, so their threads stay placed as
// they were: placement reads the diff's revs, never the session's new head.
describe("placement follows the rows' diff, not the session", () => {
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it("keeps a thread on its row, asking nothing, while a push has moved only the session", async () => {
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      asked.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.reject(new Error("offline"));
    });
    // GitHub numbers the thread's line in its root comment's commit: the head
    // the review was read at.
    const head = makeSession().head;
    const atHead = {
      ...thread("t-right", "RIGHT", 2, "on the added line"),
      commit: head,
      originalCommit: head,
    };
    renderPane([atHead]);
    await waitFor(() => expect(commentRowsUnder("RIGHT:2")).toHaveLength(1));
    const askedBefore = asked.length;
    // The push: a new head on top, the old one now the PR's latest commit but one.
    // The push changed the file: its blob at the new head is another one.
    const before = makeSession();
    const pushed = makeSession({
      head: "pushed-head",
      commits: [
        ...before.commits,
        makeCommit({
          oid: before.head,
          left: "c1oid",
          files: [makeFile(PATH, { blob: "blob-at-old-head" })],
        }),
      ],
      headFiles: [makeFile(PATH, { blob: "blob-at-pushed-head" })],
    });
    act(() => {
      queryClient.setQueryData(sessionKey(fixtureRef), pushed);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(commentRowsUnder("RIGHT:2")).toHaveLength(1);
    expect(screen.getByText("on the added line")).toBeTruthy();
    expect(asked.slice(askedBefore).filter((url) => url.includes("pushed-head"))).toEqual([]);
  });
});
