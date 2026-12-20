// Collapsible thread cards:
// a thread collapses to a one-line summary and back; the tab's `commentsMode`
// collapses or expands them all; a single toggle keeps the card where it was.

import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { ReviewThreadPayload } from "@purr/api-types";

import { diffKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  fixtureRef,
  makeComment,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { addComment, jumpToThread } from "../actions.ts";
import { setCommentsMode, useUi, type UiState } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

const PATH = "src/widget.ts";

/** Split rows (L1,R1) context · (L2,R2) a changed pair · (L3,R3) context. */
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
            { type: "del", oldNumber: 2, newNumber: null, text: "was-2" },
            { type: "add", oldNumber: null, newNumber: 2, text: "now-2" },
            { type: "context", oldNumber: 3, newNumber: 3, text: "ctx-3" },
          ],
        },
      ],
    },
  ],
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderPane = (
  threads: ReviewThreadPayload[],
  view: "split" | "unified" = "split",
  state: Partial<UiState> = {},
): void => {
  resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view, ...state });
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads }));
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, true), DIFF);
  render(<DiffPane />, { wrapper });
};

const LONG_BODY =
  "This **helper** duplicates `parseHunk` from the diff package; please reuse that one instead of keeping a second copy here.";

const discussed = makeThread({
  id: "T_OPEN",
  side: "RIGHT",
  line: 2,
  originalLine: 2,
  comments: [
    makeComment({ id: "c1", author: "reviewer", body: LONG_BODY }),
    makeComment({ id: "c2", author: "author", body: "Good catch, will do." }),
    makeComment({ id: "c3", author: "reviewer", body: "Thanks!" }),
  ],
});

const settled = makeThread({
  id: "T_DONE",
  side: "LEFT",
  line: 2,
  originalLine: 2,
  isResolved: true,
  comments: [makeComment({ id: "d1", author: "reviewer", body: "Old nit, fixed." })],
});

const card = (id: string): HTMLElement => {
  const el = document.querySelector<HTMLElement>(`[data-thread-id="${id}"]`);
  if (!el) throw new Error(`no card for ${id}`);
  return el;
};

const summaryOf = (id: string): HTMLButtonElement | null =>
  card(id).querySelector<HTMLButtonElement>("button[data-thread-summary]");

const collapseButtonOf = (id: string): HTMLButtonElement | null =>
  card(id).querySelector<HTMLButtonElement>('button[aria-label="Collapse thread"]');

describe("collapsible thread cards", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("an open thread renders expanded, with a collapse button and its id on the card", async () => {
    renderPane([discussed]);
    await screen.findByText("Good catch, will do.");
    expect(collapseButtonOf("T_OPEN")?.getAttribute("aria-expanded")).toBe("true");
    expect(summaryOf("T_OPEN")).toBeNull();
  });

  it("a collapsed thread's summary carries its first comment's severity, never a reply's", async () => {
    const flagged = makeThread({
      ...settled,
      id: "T_FLAGGED",
      comments: [
        makeComment({ id: "f1", author: "copilot", body: "Null deref.", severity: "medium" }),
        makeComment({ id: "f2", author: "author", body: "Fixed." }),
      ],
    });
    const replyFlagged = makeThread({
      ...settled,
      id: "T_REPLY_FLAGGED",
      comments: [
        makeComment({ id: "r1", author: "reviewer", body: "Why?" }),
        makeComment({ id: "r2", author: "copilot", body: "Because.", severity: "high" }),
      ],
    });
    renderPane([flagged, replyFlagged, settled]);
    await waitFor(() => expect(summaryOf("T_FLAGGED")).not.toBeNull());
    const label = summaryOf("T_FLAGGED")!.querySelector("[data-comment-severity]");
    expect(label?.getAttribute("data-comment-severity")).toBe("medium");
    expect(label?.textContent).toBe("Medium");
    expect(summaryOf("T_REPLY_FLAGGED")!.querySelector("[data-comment-severity]")).toBeNull();
    expect(summaryOf("T_DONE")!.querySelector("[data-comment-severity]")).toBeNull();
  });

  it("collapses to one summary line: author, snippet, reply count and the location chip", async () => {
    renderPane([discussed]);
    await screen.findByText("Good catch, will do.");
    fireEvent.click(collapseButtonOf("T_OPEN")!);
    const summary = summaryOf("T_OPEN")!;
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(summary.textContent).toContain("reviewer");
    // The snippet is plain text (markdown stripped) and truncated.
    expect(summary.textContent).toContain("This helper duplicates parseHunk from the diff package");
    expect(summary.textContent).not.toContain("second copy here.");
    expect(summary.textContent).toContain("2 replies");
    expect(summary.textContent).toContain("line R2");
    expect(screen.queryByText("Good catch, will do.")).toBeNull();
    expect(useUi.getState().collapsedThreads).toEqual({ T_OPEN: true });
  });

  it("expands again from the summary", async () => {
    renderPane([discussed]);
    await screen.findByText("Good catch, will do.");
    fireEvent.click(collapseButtonOf("T_OPEN")!);
    fireEvent.click(summaryOf("T_OPEN")!);
    expect(screen.getByText("Good catch, will do.")).toBeTruthy();
    expect(useUi.getState().collapsedThreads).toEqual({ T_OPEN: false });
  });

  it("a resolved thread starts collapsed, labelled Resolved, and expands like any other", async () => {
    renderPane([settled]);
    await waitFor(() => expect(summaryOf("T_DONE")).toBeTruthy());
    expect(summaryOf("T_DONE")!.textContent).toContain("Resolved");
    expect(summaryOf("T_DONE")!.textContent).toContain("Old nit, fixed.");
    expect(document.querySelector("details.thread")).toBeNull();
    fireEvent.click(summaryOf("T_DONE")!);
    expect(collapseButtonOf("T_DONE")).toBeTruthy();
  });

  it("a single reply is counted in the singular", async () => {
    renderPane([
      makeThread({
        id: "T_ONE",
        line: 2,
        originalLine: 2,
        comments: [makeComment({ id: "a" }), makeComment({ id: "b" })],
      }),
    ]);
    await waitFor(() => expect(collapseButtonOf("T_ONE")).toBeTruthy());
    fireEvent.click(collapseButtonOf("T_ONE")!);
    expect(summaryOf("T_ONE")!.textContent).toContain("1 reply");
    expect(summaryOf("T_ONE")!.textContent).not.toContain("replies");
  });

  it("collapse-all collapses every thread; expanding returns to open, where resolved threads stay folded", async () => {
    renderPane([discussed, settled]);
    await screen.findByText("Good catch, will do.");
    fireEvent.click(summaryOf("T_DONE")!);
    act(() => setCommentsMode("collapsed"));
    expect(summaryOf("T_OPEN")).toBeTruthy();
    expect(summaryOf("T_DONE")).toBeTruthy();
    act(() => setCommentsMode("open"));
    expect(collapseButtonOf("T_OPEN")).toBeTruthy();
    // The per-thread choice was cleared with the bulk change: back to the default fold.
    expect(summaryOf("T_DONE")).toBeTruthy();
  });

  it("in split view a collapsed card stays in its side's half", async () => {
    renderPane([discussed, settled]);
    await screen.findByText("Good catch, will do.");
    act(() => setCommentsMode("collapsed"));
    expect(card("T_DONE").closest("td")?.dataset.commentSide).toBe("LEFT");
    expect(card("T_OPEN").closest("td")?.dataset.commentSide).toBe("RIGHT");
  });

  it("works the same in unified view", async () => {
    renderPane([discussed], "unified");
    await screen.findByText("Good catch, will do.");
    fireEvent.click(collapseButtonOf("T_OPEN")!);
    expect(summaryOf("T_OPEN")).toBeTruthy();
    // One row under the line, its card over the code column after the move lane's cell.
    expect(
      card("T_OPEN").closest("td")?.previousElementSibling?.hasAttribute("data-move-lane"),
    ).toBe(true);
  });

  it("a single toggle keeps the card's top edge where it was", async () => {
    renderPane([discussed]);
    await screen.findByText("Good catch, will do.");
    const container = document.querySelector<HTMLElement>(".diff")!;
    container.scrollTop = 500;
    const el = card("T_OPEN");
    // The toggle reads the card's top once before its commit (300) and once
    // after (260: the new layout moved it). It must scroll by the difference.
    const tops = [300, 260];
    vi.spyOn(el, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, tops.length > 1 ? tops.shift()! : tops[0]!, 400, 50),
    );
    fireEvent.click(collapseButtonOf("T_OPEN")!);
    expect(container.scrollTop).toBe(460);
  });
});

describe("threads that must be visible expand under collapse-all", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("jumping to a thread expands it", async () => {
    renderPane([discussed, settled]);
    await screen.findByText("Good catch, will do.");
    act(() => setCommentsMode("collapsed"));
    act(() => jumpToThread(discussed));
    expect(useUi.getState().collapsedThreads).toEqual({ T_OPEN: false });
    expect(collapseButtonOf("T_OPEN")).toBeTruthy();
    expect(summaryOf("T_DONE")).toBeTruthy();
  });

  it("a thread the viewer just posted arrives expanded; existing ones stay collapsed", async () => {
    renderPane([discussed]);
    await screen.findByText("Good catch, will do.");
    act(() => setCommentsMode("collapsed"));
    const posted = makeThread({
      id: "T_NEW",
      line: 3,
      originalLine: 3,
      comments: [makeComment({ id: "n1", body: "fresh comment" })],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve(makeReview({ threads: [discussed, posted] })),
        }),
      ),
    );
    await act(async () => {
      await addComment({ side: "RIGHT", line: 3, body: "fresh comment" });
    });
    expect(useUi.getState().collapsedThreads).toEqual({ T_NEW: false });
    await screen.findByText("fresh comment");
    expect(summaryOf("T_OPEN")).toBeTruthy();
  });
});

describe("collapse overrides stay bounded by the review", () => {
  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it("drops overrides for threads the review no longer has", async () => {
    // Restored with the tab, before its review arrives.
    renderPane([discussed], "split", { collapsedThreads: { GONE: true, T_OPEN: true } });
    await waitFor(() => expect(useUi.getState().collapsedThreads).toEqual({ T_OPEN: true }));
  });
});

const typeInto = (textarea: HTMLTextAreaElement, text: string): void => {
  fireEvent.change(textarea, { target: { value: text } });
};

// Collapsing is purely a display change: text being typed in a thread (a reply,
// an edit) lives in a draft, so hiding the thread and showing it again, by
// hand or with collapse-all, brings the text back. Sending or cancelling
// clears it.
describe("typed text survives collapsing its thread", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  const replyBox = (): HTMLTextAreaElement | null =>
    card("T_OPEN").querySelector<HTMLTextAreaElement>('textarea[placeholder="Reply…"]');

  it("a reply in progress, when its thread is collapsed by hand", async () => {
    renderPane([discussed]);
    await screen.findByText("Good catch, will do.");
    fireEvent.click(within(card("T_OPEN")).getByRole("button", { name: "Reply" }));
    typeInto(replyBox()!, "half a reply");
    fireEvent.click(collapseButtonOf("T_OPEN")!);
    expect(replyBox()).toBeNull();
    fireEvent.click(summaryOf("T_OPEN")!);
    expect(replyBox()?.value).toBe("half a reply");
  });

  it("a reply in progress, through collapse-all and back", async () => {
    renderPane([discussed]);
    await screen.findByText("Good catch, will do.");
    fireEvent.click(within(card("T_OPEN")).getByRole("button", { name: "Reply" }));
    typeInto(replyBox()!, "half a reply");
    act(() => setCommentsMode("collapsed"));
    expect(summaryOf("T_OPEN")).toBeTruthy();
    act(() => setCommentsMode("open"));
    expect(replyBox()?.value).toBe("half a reply");
  });

  it("an edit in progress reopens with its text", async () => {
    const editable = makeThread({
      ...discussed,
      comments: [makeComment({ id: "mine", body: "original text", viewerCanUpdate: true })],
    });
    renderPane([editable]);
    await screen.findByText("original text");
    fireEvent.click(within(card("T_OPEN")).getByRole("button", { name: "Edit" }));
    const editor = card("T_OPEN").querySelector<HTMLTextAreaElement>("textarea")!;
    typeInto(editor, "revised text");
    fireEvent.click(collapseButtonOf("T_OPEN")!);
    fireEvent.click(summaryOf("T_OPEN")!);
    expect(card("T_OPEN").querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(
      "revised text",
    );
  });

  it("cancelling discards the draft", async () => {
    renderPane([discussed]);
    await screen.findByText("Good catch, will do.");
    fireEvent.click(within(card("T_OPEN")).getByRole("button", { name: "Reply" }));
    typeInto(replyBox()!, "never mind");
    fireEvent.click(within(card("T_OPEN")).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(card("T_OPEN")).getByRole("button", { name: "Reply" }));
    expect(replyBox()?.value).toBe("");
  });

  it("a sent reply leaves no draft behind", async () => {
    renderPane([discussed]);
    await screen.findByText("Good catch, will do.");
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const body = url.includes("/diff")
          ? DIFF
          : url.includes("/session")
            ? makeSession()
            : url.includes("/notes")
              ? emptyNotes
              : makeReview({ threads: [discussed] });
        return Promise.resolve({
          ok: true,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve(body),
        });
      }),
    );
    fireEvent.click(within(card("T_OPEN")).getByRole("button", { name: "Reply" }));
    typeInto(replyBox()!, "sent reply");
    await act(async () => {
      fireEvent.click(within(card("T_OPEN")).getAllByRole("button", { name: "Reply" }).at(-1)!);
    });
    await waitFor(() => expect(replyBox()).toBeNull());
    fireEvent.click(within(card("T_OPEN")).getByRole("button", { name: "Reply" }));
    expect(replyBox()?.value).toBe("");
  });
});
