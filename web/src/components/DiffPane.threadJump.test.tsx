// "Jump to diff" lands where the diff draws the thread's card: the jump names
// the thread, and the pane that placed it turns that into its row
// (`ThreadLanding` → `resolveThreadReveal`), so the two never disagree.

import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  BlobLinesPayload,
  BlobPayload,
  CommitView,
  LineMapPayload,
  ReviewThreadPayload,
} from "@purr/api-types";

import { diffKey, lineMapKey, notesKey, rangeViewKey, reviewKey, sessionKey } from "../queries.ts";
import { prBlobQuery } from "../queries/blob.ts";
import { resetGestureTrackingForTests, setGestureActiveForTesting } from "../lib/gesture.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  fixtureRef,
  makeCommit,
  makeRangeView,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { jumpToThread } from "../actions.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { clearFlashTimer } from "../reviewNavigation.ts";
import { useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

const PATH = "src/widget.ts";

/** Head rows 1–5 of `PATH`, line 3 changed. */
const DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      displayPath: PATH,
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "ctx-1" },
            { type: "context", oldNumber: 2, newNumber: 2, text: "ctx-2" },
            { type: "del", oldNumber: 3, newNumber: null, text: "was-3" },
            { type: "add", oldNumber: null, newNumber: 3, text: "now-3" },
            { type: "context", oldNumber: 4, newNumber: 4, text: "ctx-4" },
            { type: "context", oldNumber: 5, newNumber: 5, text: "ctx-5" },
          ],
        },
      ],
    },
  ],
};

/**
 * The viewer's review commit, newer than this session: in the session's
 * since revisions, not its commits — a revision it can name but not open.
 */
const REVIEWED = "f00dbabe00000000000000000000000000000000";

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderPane = (
  threads: ReviewThreadPayload[],
  head = "head-sha",
  commits?: CommitView[],
): void => {
  resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "split" });
  queryClient.setQueryData(
    sessionKey(fixtureRef),
    makeSession({ head, sinceRevs: [REVIEWED], ...(commits ? { commits } : {}) }),
  );
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads }));
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  // The jump widens context to the full file: the pane reads that diff.
  for (const context of [3, FULL_CONTEXT]) {
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, context, true), DIFF);
  }
  render(<DiffPane panelId={useUi.getState().panels.active} />, { wrapper });
};

/** Seeds the line map REVIEWED → head the pane places a thread numbered at REVIEWED with. */
const seedMapFromReviewed = (map: LineMapPayload): void => {
  queryClient.setQueryData(
    lineMapKey(
      fixtureRef,
      "unbound",
      { rev: REVIEWED, path: PATH },
      { rev: "head-sha", path: PATH },
    ),
    map,
  );
};

/** Every reveal request the store holds from now on (a landing clears its own once answered). */
const recordReveals = (): { scroll: string; target?: string }[] => {
  const seen: { scroll: string; target?: string }[] = [];
  const stop = useUi.subscribe((state, prev) => {
    const req = state.revealRequest;
    if (req && req !== prev.revealRequest) seen.push({ scroll: req.scroll, target: req.target });
  });
  stops.push(stop);
  return seen;
};
const stops: (() => void)[] = [];

/** The row key of every element the pane scrolls into view from now on. */
const recordScrolls = (): string[] => {
  const keys: string[] = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
    keys.push(
      this.getAttribute("data-right-key") ??
        this.getAttribute("data-left-key") ??
        this.getAttribute("data-line-key") ??
        this.tagName,
    );
  });
  return keys;
};

/** The row key of the code row a thread's card is drawn under. */
const cardRow = (threadId: string): string | null => {
  let row: Element | null =
    document.querySelector(`[data-thread-id="${threadId}"]`)?.closest("tr") ?? null;
  while (row) {
    const keyed = row.querySelector("[data-right-key], [data-left-key]") ?? row;
    const key = keyed.getAttribute("data-right-key") ?? keyed.getAttribute("data-left-key");
    if (key) return key;
    row = row.previousElementSibling;
  }
  return null;
};

const makeBlob = (path: string, rev: string, lines: string[]): BlobPayload => {
  const content = `${lines.join("\n")}\n`;
  return {
    owner: "octo",
    repo: "purr",
    rev,
    oid: rev,
    path,
    content,
    lines,
    totalLines: lines.length,
    size: content.length,
    binary: false,
  };
};

const atReviewed = (line: number): ReviewThreadPayload =>
  makeThread({
    id: "T_reviewed",
    path: PATH,
    side: "RIGHT",
    commit: REVIEWED,
    originalCommit: REVIEWED,
    line,
    originalLine: line,
  });

describe("Jump to diff lands on the thread's placed row", () => {
  afterEach(() => {
    cleanup();
    for (const stop of stops.splice(0)) stop();
    clearFlashTimer();
    resetGestureTrackingForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("lands on a head thread's own line", async () => {
    const thread = makeThread({
      id: "T_head",
      path: PATH,
      side: "RIGHT",
      line: 4,
      originalLine: 4,
    });
    renderPane([thread]);
    const reveals = recordReveals();
    jumpToThread(thread);
    await waitFor(() => expect(useUi.getState().flashLine).toBe("RIGHT:4"));
    expect(reveals).toEqual([{ scroll: "thread" }, { scroll: "line", target: "RIGHT:4" }]);
  });

  it("lands a thread numbered at a revision the session can't open on the row its line maps to", async () => {
    // Two lines inserted above line 1 between REVIEWED and head: 1 → 3.
    seedMapFromReviewed({
      status: "mapped",
      hunks: [{ fromStart: 0, fromCount: 0, toStart: 1, toCount: 2 }],
    });
    const thread = atReviewed(1);
    renderPane([thread]);
    const reveals = recordReveals();
    const scrolls = recordScrolls();
    jumpToThread(thread);
    await waitFor(() => expect(useUi.getState().flashLine).toBe("RIGHT:3"));
    expect(reveals).toEqual([{ scroll: "thread" }, { scroll: "line", target: "RIGHT:3" }]);
    // The pane scrolls to that row, and the card is drawn under it.
    await waitFor(() => expect(scrolls).toContain("RIGHT:3"));
    expect(cardRow("T_reviewed")).toBe("RIGHT:3");
  });

  it("lands on the card's row when the diff on screen predates the session's head", async () => {
    // A push moved the session's head; the diff on screen is still the one
    // before it (`diffSides`). The thread is numbered at the new head, and the
    // card is drawn where that line maps on the rows shown: 1 → 3.
    queryClient.setQueryData(
      lineMapKey(
        fixtureRef,
        "unbound",
        { rev: "new-head", path: PATH },
        { rev: "head-sha", path: PATH },
      ),
      { status: "mapped", hunks: [{ fromStart: 0, fromCount: 0, toStart: 1, toCount: 2 }] },
    );
    const thread = makeThread({
      id: "T_new",
      path: PATH,
      side: "RIGHT",
      commit: "new-head",
      line: 1,
      originalLine: 1,
    });
    renderPane([thread], "new-head");
    const scrolls = recordScrolls();
    jumpToThread(thread);
    await waitFor(() => expect(useUi.getState().flashLine).toBe("RIGHT:3"));
    await waitFor(() => expect(scrolls).toContain("RIGHT:3"));
    expect(cardRow("T_new")).toBe("RIGHT:3");
  });

  it("lands an outdated thread on its original line in the view since its commit", async () => {
    // "Changes since orig": the left side is the file as of the commit the
    // comment was written at, where the outdated thread's line still exists.
    const since = "since:orig-sha";
    const sinceDiff = { ...DIFF, revs: { left: "orig-sha", right: "head-sha" } };
    for (const context of [3, FULL_CONTEXT]) {
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", since, PATH, context, true),
        sinceDiff,
      );
    }
    const thread = makeThread({
      id: "T_old",
      path: PATH,
      side: "RIGHT",
      isOutdated: true,
      line: null,
      originalCommit: "orig-sha",
      originalLine: 3,
    });
    // The file's blob at orig differs from head's: the line was rewritten since.
    renderPane([thread], "head-sha", [
      makeCommit({ oid: "orig-sha", files: [makeFile(PATH, { blob: "blob-at-orig" })] }),
    ]);
    const reveals = recordReveals();
    jumpToThread(thread);
    await waitFor(() => expect(useUi.getState().flashLine).toBe("LEFT:3"));
    expect(useUi.getState().scope).toBe(since);
    expect(reveals).toEqual([{ scroll: "thread" }, { scroll: "line", target: "LEFT:3" }]);
  });

  it("waits for the since view's range before calling a force-pushed thread unplaced", async () => {
    // The comment's commit is gone from the PR; only the since view's range
    // names it (its `sinceRevs`). Until that view lands, placement has no
    // anchor for the thread, which is not yet a verdict.
    const since = "since:9a9a9a9a00000000000000000000000000000000";
    const sinceDiff = {
      ...DIFF,
      revs: { left: "9a9a9a9a00000000000000000000000000000000", right: "head-sha" },
    };
    for (const context of [3, FULL_CONTEXT]) {
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", since, PATH, context, true),
        sinceDiff,
      );
    }
    const thread = makeThread({
      id: "T_gone",
      path: PATH,
      side: "RIGHT",
      isOutdated: true,
      line: null,
      originalCommit: "9a9a9a9a00000000000000000000000000000000",
      originalLine: 3,
    });
    // The range view's request is still in flight.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    renderPane([thread]);
    const reveals = recordReveals();
    jumpToThread(thread);
    await waitFor(() => expect(useUi.getState().scope).toBe(since));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(reveals).toEqual([{ scroll: "thread" }]);
    // The "not in this view" block says it is still locating, not why it has no row.
    expect(document.querySelector("[data-unplaced-pending]")).not.toBeNull();
    // The range view's request answers.
    const rangeKey = rangeViewKey(fixtureRef, "unbound", since, "hidden");
    await act(async () => {
      await queryClient.cancelQueries({ queryKey: rangeKey });
      queryClient.setQueryData(
        rangeKey,
        makeRangeView({
          from: "9a9a9a9a00000000000000000000000000000000",
          to: "head-sha",
          left: "9a9a9a9a00000000000000000000000000000000",
          sinceRevs: ["9a9a9a9a00000000000000000000000000000000"],
        }),
      );
    });
    await waitFor(() => expect(useUi.getState().flashLine).toBe("LEFT:3"));
    expect(reveals).toEqual([{ scroll: "thread" }, { scroll: "line", target: "LEFT:3" }]);
  });

  it("waits for the since view's range before landing on a row it can still move", async () => {
    // A live thread numbered at a commit only the since view's range names
    // (its `sinceRevs`). Before that view lands, placement numbers it at head
    // (RIGHT:3); the view then supplies its revision, which maps it to RIGHT:4.
    const since = "since:9a9a9a9a00000000000000000000000000000000";
    const posted = "7b7b7b7b00000000000000000000000000000000";
    for (const context of [3, FULL_CONTEXT]) {
      queryClient.setQueryData(diffKey(fixtureRef, "unbound", since, PATH, context, true), DIFF);
    }
    queryClient.setQueryData(
      lineMapKey(
        fixtureRef,
        "unbound",
        { rev: posted, path: PATH },
        { rev: "head-sha", path: PATH },
      ),
      { status: "mapped", hunks: [{ fromStart: 0, fromCount: 0, toStart: 1, toCount: 1 }] },
    );
    const thread = makeThread({
      id: "T_posted",
      path: PATH,
      side: "RIGHT",
      commit: posted,
      line: 3,
      originalLine: 3,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    renderPane([thread]);
    const reveals = recordReveals();
    jumpToThread(thread, { scope: since });
    await waitFor(() => expect(useUi.getState().scope).toBe(since));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(reveals).toEqual([{ scroll: "thread" }]);
    // The range view's request answers.
    const rangeKey = rangeViewKey(fixtureRef, "unbound", since, "hidden");
    await act(async () => {
      await queryClient.cancelQueries({ queryKey: rangeKey });
      queryClient.setQueryData(
        rangeKey,
        makeRangeView({ to: "head-sha", left: "base-sha", sinceRevs: [posted] }),
      );
    });
    await waitFor(() => expect(useUi.getState().flashLine).toBe("RIGHT:4"));
    expect(reveals).toEqual([{ scroll: "thread" }, { scroll: "line", target: "RIGHT:4" }]);
  });

  it("waits out a refetch of the since view's range before landing", async () => {
    // A cached range that predates the thread's commit is being replaced by
    // one that names it (`sinceRevs`), which moves the card from RIGHT:3 to
    // RIGHT:4. Landing on the cached range's row would leave the card.
    const since = "since:9a9a9a9a00000000000000000000000000000000";
    const posted = "7b7b7b7b00000000000000000000000000000000";
    for (const context of [3, FULL_CONTEXT]) {
      queryClient.setQueryData(diffKey(fixtureRef, "unbound", since, PATH, context, true), DIFF);
    }
    queryClient.setQueryData(
      lineMapKey(
        fixtureRef,
        "unbound",
        { rev: posted, path: PATH },
        { rev: "head-sha", path: PATH },
      ),
      { status: "mapped", hunks: [{ fromStart: 0, fromCount: 0, toStart: 1, toCount: 1 }] },
    );
    const rangeKey = rangeViewKey(fixtureRef, "unbound", since, "hidden");
    queryClient.setQueryData(rangeKey, makeRangeView({ to: "head-sha", left: "base-sha" }));
    const thread = makeThread({
      id: "T_posted",
      path: PATH,
      side: "RIGHT",
      commit: posted,
      line: 3,
      originalLine: 3,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    renderPane([thread]);
    let answer!: () => void;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: rangeKey, exact: true, refetchType: "none" });
    });
    void queryClient.fetchQuery({
      queryKey: rangeKey,
      staleTime: 0,
      queryFn: () =>
        new Promise((resolve) => {
          answer = () =>
            resolve(makeRangeView({ to: "head-sha", left: "base-sha", sinceRevs: [posted] }));
        }),
    });
    const reveals = recordReveals();
    jumpToThread(thread, { scope: since });
    await waitFor(() => expect(useUi.getState().scope).toBe(since));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(reveals).toEqual([{ scroll: "thread" }]);
    act(() => answer());
    await waitFor(() => expect(useUi.getState().flashLine).toBe("RIGHT:4"));
    expect(reveals).toEqual([{ scroll: "thread" }, { scroll: "line", target: "RIGHT:4" }]);
  });

  it("opens the file's start when a refresh removes the thread mid-jump", async () => {
    // Its line map is still loading when the refreshed review drops it.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const thread = atReviewed(1);
    renderPane([thread]);
    const reveals = recordReveals();
    jumpToThread(thread);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(reveals).toEqual([{ scroll: "thread" }]);
    act(() => {
      queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [] }));
    });
    await waitFor(() => expect(reveals).toEqual([{ scroll: "thread" }, { scroll: "file-start" }]));
  });

  it("lands once a refetch of the diff ends, even when it returns the same rows", async () => {
    const thread = makeThread({
      id: "T_head",
      path: PATH,
      side: "RIGHT",
      line: 4,
      originalLine: 4,
    });
    renderPane([thread]);
    const key = diffKey(fixtureRef, "unbound", "head", PATH, FULL_CONTEXT, true);
    let answer!: () => void;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
    });
    void queryClient.fetchQuery({
      queryKey: key,
      staleTime: 0,
      queryFn: () =>
        new Promise((resolve) => {
          // The same rows: structural sharing keeps the cached data, and placements.
          answer = () => resolve(DIFF);
        }),
    });
    const reveals = recordReveals();
    jumpToThread(thread);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(reveals).toEqual([{ scroll: "thread" }]);
    act(() => answer());
    await waitFor(() => expect(useUi.getState().flashLine).toBe("RIGHT:4"));
  });

  it("waits for context rows that load mid-gesture instead of calling the thread unplaced", async () => {
    // Line 8 is outside the diff's rows: the pane fetches its context rows,
    // which load while the reader is scrolling and are spliced in after.
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof Request
              ? input.url
              : input.toString();
        if (!url.includes("/lines?")) return new Promise(() => {});
        const params = new URL(url, "http://x").searchParams;
        const from = Number(params.get("from"));
        const to = Number(params.get("to"));
        const payload: BlobLinesPayload = {
          rev: params.get("rev") ?? "",
          path: params.get("path") ?? "",
          from,
          to,
          lines: Array.from({ length: to - from + 1 }, (_, i) => `L${from + i}`),
        };
        return Promise.resolve(new Response(JSON.stringify(payload)));
      }),
    );
    const thread = makeThread({ id: "T_ctx", path: PATH, side: "RIGHT", line: 8, originalLine: 8 });
    renderPane([thread]);
    setGestureActiveForTesting(true);
    const reveals = recordReveals();
    jumpToThread(thread);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(reveals).toEqual([{ scroll: "thread" }]);
    act(() => setGestureActiveForTesting(false));
    await waitFor(() => expect(useUi.getState().flashLine).toBe("RIGHT:8"));
  });

  it("opens the file's start when the thread's line is not in this diff", async () => {
    seedMapFromReviewed({ status: "absent", hunks: [] });
    const thread = atReviewed(1);
    renderPane([thread]);
    const reveals = recordReveals();
    jumpToThread(thread);
    await waitFor(() => expect(reveals).toEqual([{ scroll: "thread" }, { scroll: "file-start" }]));
    expect(useUi.getState().flashLine).toBeNull();
    expect(useUi.getState().focusLine).toBeNull();
  });

  it("scrolls to a comment in a rendered Markdown file whose only change is hidden whitespace", async () => {
    const path = "docs/guide.md";
    const lines = ["# Guide", "", "First paragraph.", "", "Second paragraph."];
    const thread = makeThread({ id: "T_md", path, side: "RIGHT", line: 5, originalLine: 5 });
    resetUi({ scope: "head", path, hideWhitespace: true, booted: true });
    queryClient.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ base: "base-sha", head: "head-sha", headFiles: [makeFile(path)] }),
    );
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [thread] }));
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    // The diff has no entry for the file: rendered view draws it from its blobs.
    for (const context of [3, FULL_CONTEXT]) {
      queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, context, true), {
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: true,
        files: [],
      });
    }
    for (const rev of ["base-sha", "head-sha"]) {
      queryClient.setQueryData(
        prBlobQuery(fixtureRef, "unbound", path, rev).queryKey,
        makeBlob(path, rev, lines),
      );
    }
    render(<DiffPane panelId={useUi.getState().panels.active} />, { wrapper });
    const scrolls = recordScrolls();
    jumpToThread(thread);
    await waitFor(() => expect(scrolls).toContain("RIGHT:5"));
    expect(useUi.getState().toast).toBeNull();
  });
});
