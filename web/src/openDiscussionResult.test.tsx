// Going to a result of the Discussion search: through the search panel's own keys, into the
// Conversation pane, the diff, the review drawer and the Artifacts tab as the app shows them.

import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationCommentPayload, ReviewPayload } from "@purr/api-types";

import { jumpToSearchResult, openDiscussionResult } from "./actions.ts";
import { DiffPane } from "./components/DiffPane.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { ReviewBar } from "./components/ReviewBar.tsx";
import { SearchPanel } from "./components/SearchPanel.tsx";
import { conversationFind } from "./lib/conversationFind.ts";
import { FULL_CONTEXT } from "./lib/diff.ts";
import type { DiscussionRow, DiscussionTarget } from "./lib/discussionSearch.ts";
import {
  conversationDraftKey,
  editDraftKey,
  fileDraftKey,
  lineDraftKey,
  postingEditDraftKey,
  replyDraftKey,
  reviewBodyDraftKey,
} from "./lib/drafts.ts";
import { selectSearchOpen } from "./lib/searchTabs.ts";
import { queryClient } from "./queryClient.ts";
import { artifactsKey, artifactsNewestKey } from "./queries/keys.ts";
import { diffKey, notesKey, reviewKey, sessionKey } from "./queries.ts";
import { clearFlashTimer } from "./reviewNavigation.ts";
import { openSearch, setInspectorTab, updateSearch, useUi } from "./store.ts";
import {
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
  makeArtifactVersion,
  makeComment,
  makeConversationComment,
  makeNote,
  makeNotes,
  makeReview,
  makeSearchResult,
  makeSession,
  makeThread,
  makeTimelineReview,
  resetUi,
  setSeededReview,
} from "./test/fixtures.tsx";

const PATH = "src/widget.ts";

/** Head rows 1–5 of `PATH`. */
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
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "one" },
            { type: "context", oldNumber: 2, newNumber: 2, text: "two" },
            { type: "add", oldNumber: null, newNumber: 3, text: "three" },
            { type: "context", oldNumber: 3, newNumber: 4, text: "four" },
            { type: "context", oldNumber: 4, newNumber: 5, text: "five" },
          ],
        },
      ],
    },
  ],
};

const pane = (): HTMLElement => {
  const found = document.querySelector<HTMLElement>("[data-conversation-pane]");
  if (!found) throw new Error("the Conversation pane isn't shown");
  return found;
};
const item = (id: string): HTMLElement => {
  const found = [...pane().querySelectorAll<HTMLElement>("[data-conversation-item]")].find(
    (element) => element.getAttribute("data-conversation-item") === id,
  );
  if (!found) throw new Error(`no item ${id}`);
  return found;
};

/** The conversation's items lie 1000px apart; jsdom has no layout. */
const ITEM_PX = 1000;
const placeOf = (id: string): number =>
  [...pane().querySelectorAll("[data-conversation-item]")].indexOf(item(id)) * ITEM_PX;

const stubLayout = (): void => {
  const rect = function (this: Range): DOMRect {
    const start = this.startContainer;
    const holder = (start instanceof Element ? start : start.parentElement)?.closest(
      "[data-conversation-item]",
    );
    const id = holder?.getAttribute("data-conversation-item");
    return id ? new DOMRect(0, placeOf(id) - pane().scrollTop, 40, 0) : new DOMRect(0, 0, 40, 20);
  };
  Object.assign(Range.prototype, {
    getBoundingClientRect: rect,
    getClientRects(this: Range) {
      return [rect.call(this)];
    },
  });
};

let requests: string[] = [];

beforeEach(() => {
  requests = [];
  stubLayout();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      requests.push(input instanceof Request ? input.url : String(input));
      // Nothing here needs an answer; a refused refresh would replace the review drawer.
      return new Promise<Response>(() => {});
    }),
  );
  resetUi({
    path: PATH,
    scope: "head",
    booted: true,
    hideWhitespace: true,
    searchMode: "discussion",
    inspector: { open: true, tab: "inbox" },
  });
});

afterEach(() => {
  conversationFind.close();
  clearFlashTimer();
  vi.unstubAllGlobals();
  queryClient.clear();
});

const App = () => {
  const inspector = useUi((state) => state.inspector.open);
  return (
    <>
      <DiffPane panelId={useUi((state) => state.panels.active)} />
      {inspector && <Inspector />}
      <ReviewBar />
      <SearchPanel />
    </>
  );
};

interface Shown {
  readonly query?: string;
  readonly body?: string;
  readonly review?: Partial<ReviewPayload>;
  readonly notes?: Parameters<typeof makeNotes>[0];
  readonly drafts?: Record<string, string>;
}

const setReview = (review: Partial<ReviewPayload>): void => {
  setSeededReview(fixtureRef, makeReview(review));
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview(review));
};

const show = ({ query = "retry", body = "", review = {}, notes = [], drafts }: Shown): void => {
  const session = makeSession();
  queryClient.setQueryData(sessionKey(fixtureRef), {
    ...session,
    pr: { ...session.pr, body },
  });
  setReview(review);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), makeNotes(notes));
  for (const context of [3, FULL_CONTEXT]) {
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, context, true), DIFF);
  }
  if (drafts) useUi.setState({ drafts });
  openSearch();
  updateSearch({ query });
  render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  );
};

const input = (): HTMLElement => screen.getByRole("combobox");
const select = async (text: string): Promise<void> => {
  const row = await waitFor(() => {
    const found = screen
      .queryAllByRole("option")
      .find(({ textContent }) => textContent?.includes(text));
    if (!found) throw new Error(`no row with ${text}`);
    return found;
  });
  fireEvent.click(row);
  await waitFor(() => expect(row.getAttribute("aria-selected")).toBe("true"));
};
const enter = (modifiers = {}): void => {
  act(() => input().focus());
  fireEvent.keyDown(input(), { key: "Enter", ...modifiers });
};
const go = async (text: string, modifiers = {}): Promise<void> => {
  await select(text);
  enter(modifiers);
};
/** Lets every pending frame, match and landing happen. */
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
const bar = (): HTMLElement | null =>
  screen.queryByRole("search", { name: "Find in conversation" });
const searchKeepsFocus = (): void => {
  expect(document.activeElement).toBe(input());
  expect(selectSearchOpen(useUi.getState())).toBe(true);
};

const comment = (
  id: string,
  body: string,
  minute: number,
  overrides: Partial<ConversationCommentPayload> = {},
): ConversationCommentPayload =>
  makeConversationComment({
    id,
    body,
    createdAt: `2026-08-30T00:${String(minute).padStart(2, "0")}:00Z`,
    ...overrides,
  });

const conversation = [
  comment("a", "please retry a", 1),
  comment("b", "then retry b, and retry", 2),
  comment("c", "nothing", 3),
  comment("d", "see [the docs](https://retry.example)", 4),
];

describe("going to the conversation", () => {
  it.each([true, false])(
    "opens the find bar on the item's first match, and keeps the focus (pane shown before: %s)",
    async (shown) => {
      useUi.setState({ inspector: { open: shown, tab: "convo" }, conversationOpen: shown });
      show({ body: "retry it", review: { conversation } });
      await go("then retry b");
      await waitFor(() => expect(bar()).not.toBeNull());
      await waitFor(() => expect(pane().scrollTop).toBe(placeOf("comment:b")));
      expect(bar()!.textContent).toContain("3 of 4");
      expect(conversationFind.getSnapshot().query).toEqual({
        text: "retry",
        matchCase: false,
        wholeWord: false,
        regex: false,
      });
      searchKeepsFocus();
      expect(useUi.getState().conversationFocusNonce).toBe(0);
    },
  );

  it("leaves the focus alone when the pane opens with an edit under way", async () => {
    show({
      review: {
        conversation: [comment("e", "was", 0, { viewerCanUpdate: true }), ...conversation],
      },
      drafts: { [editDraftKey("e")]: "half edited" },
    });
    await go("then retry b");
    await waitFor(() => expect(bar()).not.toBeNull());
    expect(pane().querySelector("textarea")).not.toBeNull();
    searchKeepsFocus();
  });

  it("opens it with the search's own options", async () => {
    useUi.setState({ searchToggles: { matchCase: true, wholeWord: false, regex: false } });
    show({
      review: { conversation: [comment("a", "retry", 1), comment("b", "Retry", 2)] },
      query: "Retry",
    });
    await go("Retry");
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 1"));
    expect(conversationFind.getSnapshot().query.matchCase).toBe(true);
  });

  it("goes to the description, and to another result with the bar open", async () => {
    show({ body: "retry it", review: { conversation } });
    await go("then retry b");
    await waitFor(() => expect(bar()?.textContent).toContain("3 of 4"));
    await go("retry it");
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 4"));
    expect(pane().scrollTop).toBe(0);
    // Again to the same one, after the reader stepped away.
    fireEvent.click(within(bar()!).getByRole("button", { name: /next/i }));
    await waitFor(() => expect(bar()?.textContent).toContain("2 of 4"));
    enter();
    await waitFor(() => expect(bar()?.textContent).toContain("1 of 4"));
  });

  it("lands once the pane's remembered place is restored", async () => {
    useUi.setState({ inspector: { open: true, tab: "convo" }, conversationOpen: true });
    show({ review: { conversation } });
    pane().scrollTop = 5555;
    fireEvent.scroll(pane());
    act(() => setInspectorTab("inbox"));
    await go("then retry b");
    await settle();
    expect(pane().scrollTop).toBe(placeOf("comment:b"));
  });

  it("only scrolls to and marks an item that shows no match", async () => {
    show({ review: { conversation } });
    await go("the docs");
    await waitFor(() => expect(item("comment:d").hasAttribute("data-marked")).toBe(true));
    expect(pane().scrollTop).toBe(placeOf("comment:d"));
    expect(bar()).toBeNull();
    searchKeepsFocus();
  });

  it("closes the bar an earlier result opened, for one that shows no match", async () => {
    show({ review: { conversation } });
    await go("then retry b");
    await waitFor(() => expect(bar()).not.toBeNull());
    await go("the docs");
    await waitFor(() => expect(item("comment:d").hasAttribute("data-marked")).toBe(true));
    expect(bar()).toBeNull();
  });

  it.each<[string, () => void]>([
    [
      "a PR tab switch",
      () => {
        const { pr } = useUi.getState();
        useUi.setState({ pr: { ...pr!, locator: "other" } });
        useUi.setState({ pr });
      },
    ],
    [
      "a jump",
      () =>
        jumpToSearchResult(
          makeSearchResult({ kind: "add", path: PATH, line: 2, side: "RIGHT", text: "two" }),
          { scope: "head", revs: { left: "base-sha", right: "head-sha" } },
        ),
    ],
    ["another file", () => useUi.setState({ path: "README.md" })],
    ["the reader's scroll of the pane", () => fireEvent.wheel(pane(), { deltaY: 50 })],
    ["another Inspector tab", () => setInspectorTab("notes")],
  ])("%s before it lands cancels it", async (_name, happen) => {
    useUi.setState({ inspector: { open: true, tab: "convo" }, conversationOpen: true });
    show({ review: { conversation } });
    const before = pane().scrollTop;
    await go("then retry b");
    act(happen);
    await settle();
    act(() => setInspectorTab("convo", { focus: false }));
    await settle();
    expect(bar()).toBeNull();
    expect(pane().scrollTop).toBe(before);
  });

  it("lands only on the last of two results", async () => {
    show({ body: "retry it", review: { conversation } });
    await select("please retry a");
    enter();
    const scrolled: number[] = [];
    act(() =>
      openDiscussionResult(rowTo({ kind: "conversation", item: "comment:b" }), {
        text: "retry",
        matchCase: false,
        wholeWord: false,
        regex: false,
      }),
    );
    const stop = conversationFind.subscribe(() =>
      scrolled.push(conversationFind.getSnapshot().current),
    );
    await settle();
    stop();
    expect(scrolled.filter((at) => at !== -1).every((at) => at === 2)).toBe(true);
    expect(pane().scrollTop).toBe(placeOf("comment:b"));
  });

  it("doesn't take the focus back from the reply box", async () => {
    useUi.setState({ inspector: { open: true, tab: "convo" }, conversationOpen: true });
    show({ review: { conversation } });
    await go("then retry b");
    const reply = screen.getByPlaceholderText("Leave a comment on the conversation…");
    act(() => reply.focus());
    await waitFor(() => expect(bar()).not.toBeNull());
    await settle();
    expect(document.activeElement).toBe(reply);
  });

  it("says so when the item has gone, and goes nowhere else", async () => {
    show({
      review: { conversation: [comment("local:1", "retry queued", 1, { local: true })] },
    });
    await select("retry queued");
    const frames: FrameRequestCallback[] = [];
    const held = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockImplementation((callback) => frames.push(callback));
    enter();
    act(() => setReview({ conversation: [comment("IC_9", "retry queued", 1)] }));
    await waitFor(() => expect(item("comment:IC_9")).toBeTruthy());
    held.mockRestore();
    act(() => frames.forEach((frame) => frame(0)));
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toMatch("That text is no longer in the conversation"),
    );
    expect(bar()).toBeNull();
    expect(pane().querySelector("[data-marked]")).toBeNull();
  });

  it("asks for nothing", async () => {
    useUi.setState({ inspector: { open: true, tab: "convo" }, conversationOpen: true });
    show({ body: "retry it", review: { conversation } });
    await select("then retry b");
    await settle();
    requests = [];
    enter();
    await waitFor(() => expect(bar()).not.toBeNull());
    await settle();
    expect(requests).toEqual([]);
  });
});

const rowTo = (target: DiscussionTarget): DiscussionRow => ({
  id: "row",
  source: {
    id: "row",
    group: "conversation",
    body: "retry",
    target,
    author: null,
    at: null,
    location: null,
    badges: [],
    ownerLogin: null,
  },
  excerpt: { text: "retry", start: 0, end: 5, partial: false },
  line: 1,
  more: 0,
});

describe("going to a thread or a note", () => {
  const thread = makeThread({
    path: PATH,
    line: 3,
    comments: [makeComment({ body: "retry in thread" })],
  });

  it.each([false, true])("opens a thread at its line (split: %s)", async (split) => {
    show({ review: { threads: [thread] } });
    await go("retry in thread", { ctrlKey: split });
    await waitFor(() => expect(useUi.getState().flashLine).toBe("RIGHT:3"));
    expect(useUi.getState().panels.panels).toHaveLength(split ? 2 : 1);
    searchKeepsFocus();
  });

  it.each([false, true])("opens a note at its line (split: %s)", async (split) => {
    show({ notes: [makeNote({ name: "retry note", line: 4 })] });
    await go("retry note", { ctrlKey: split });
    await waitFor(() => expect(useUi.getState().flashLine).toBe("RIGHT:4"));
    expect(useUi.getState().panels.panels).toHaveLength(split ? 2 : 1);
    searchKeepsFocus();
  });

  it.each([
    ["its line", 4, "RIGHT:4"],
    ["its file", null, null],
  ])("shows %s, and says why, when the thread has gone", async (_name, line, flashed) => {
    show({ review: { threads: [] } });
    act(() =>
      openDiscussionResult(
        rowTo({ kind: "thread", thread: { ...thread, line }, commentId: "PRRC_1" }),
        { text: "retry", matchCase: false, wholeWord: false, regex: false },
      ),
    );
    expect(useUi.getState().toast?.message).toMatch(
      "That thread is no longer on this pull request",
    );
    expect(useUi.getState()).toMatchObject({ path: PATH, flashLine: flashed });
  });
});

describe("going to a draft", () => {
  const editable = { viewerCanUpdate: true };

  /** Opens the result twice: with its place not shown before, and with its editor mounted. */
  const opensEditor = async (text: string, editor: () => HTMLElement | null): Promise<void> => {
    await go(text);
    await waitFor(() => {
      expect(editor()).not.toBeNull();
      expect(document.activeElement).toBe(editor());
    });
    expect(selectSearchOpen(useUi.getState())).toBe(true);
    await settle();
    const mounted = editor();
    act(() => input().focus());
    await settle();
    enter();
    await waitFor(() => expect(document.activeElement).toBe(mounted));
    expect(editor()).toBe(mounted);
  };
  const editorWith = (text: string, surface: string) => (): HTMLElement | null =>
    [...document.querySelectorAll<HTMLTextAreaElement>(`${surface} textarea`)].find(
      ({ value }) => value === text,
    ) ?? null;

  it("scrolls to a conversation comment's edit and focuses it", async () => {
    show({
      review: { conversation: [comment("a", "first", 1), comment("b", "was", 2, editable)] },
      drafts: { [editDraftKey("b")]: "retry edited" },
    });
    await opensEditor("retry edited", editorWith("retry edited", "[data-conversation-pane]"));
    expect(pane().scrollTop).toBe(placeOf("comment:b"));
  });

  it("scrolls to a review body's edit and focuses it", async () => {
    show({
      review: { timeline: [makeTimelineReview({ id: "R", body: "was", ...editable })] },
      drafts: { [editDraftKey("R")]: "retry edited" },
    });
    await opensEditor("retry edited", editorWith("retry edited", "[data-conversation-pane]"));
    expect(pane().scrollTop).toBe(placeOf("event:R"));
  });

  it("leaves the focus where the reader took it before the edit is reached", async () => {
    useUi.setState({ inspector: { open: true, tab: "convo" }, conversationOpen: true });
    show({
      review: { conversation: [comment("b", "was", 2, editable)] },
      drafts: { [editDraftKey("b")]: "retry edited" },
    });
    await go("retry edited");
    const reply = screen.getByPlaceholderText("Leave a comment on the conversation…");
    act(() => reply.focus());
    await settle();
    expect(document.activeElement).toBe(reply);
  });

  it("focuses the conversation's reply box", async () => {
    show({ drafts: { [conversationDraftKey()]: "retry said" } });
    await opensEditor("retry said", editorWith("retry said", "[data-conversation-reply]"));
  });

  const inDiff = "[data-panel-id]";
  const thread = makeThread({
    path: PATH,
    line: 3,
    comments: [makeComment({ id: "tc", body: "was", ...editable })],
  });

  it("goes to a thread comment's edit", async () => {
    show({
      review: { threads: [thread] },
      drafts: { [editDraftKey("tc")]: "retry edited" },
    });
    await opensEditor("retry edited", editorWith("retry edited", inDiff));
  });

  it("goes to a reply", async () => {
    show({
      review: { threads: [thread] },
      drafts: { [replyDraftKey(thread.id)]: "retry replied" },
    });
    await opensEditor("retry replied", editorWith("retry replied", inDiff));
  });

  it("goes to a new line comment", async () => {
    show({ drafts: { [lineDraftKey(PATH, "RIGHT", 3)]: "retry line" } });
    await opensEditor("retry line", editorWith("retry line", inDiff));
  });

  it("goes to a new file comment", async () => {
    show({ drafts: { [fileDraftKey(PATH)]: "retry file" } });
    await opensEditor("retry file", editorWith("retry file", inDiff));
  });

  it("opens the review drawer on the review's own text", async () => {
    show({ drafts: { [reviewBodyDraftKey(null)]: "retry overall" } });
    await go("retry overall");
    const drawer = await screen.findByRole("dialog", { name: "Review" });
    await waitFor(() =>
      expect(document.activeElement).toBe(within(drawer).getByPlaceholderText("Overall comment…")),
    );
    expect(selectSearchOpen(useUi.getState())).toBe(true);
  });

  it("opens a refused edit on its comment while that is queued", async () => {
    show({
      review: { conversation: [comment("local:1", "was", 1, { local: true, ...editable })] },
      drafts: { [postingEditDraftKey("local:1")]: "retry refused" },
    });
    await go("retry refused");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        editorWith("retry refused", "[data-conversation-pane]")(),
      ),
    );
    expect(useUi.getState().drawerOpen).toBe(false);
  });

  it.each([
    ["a refused edit whose comment was posted", postingEditDraftKey("local:1"), {}],
    ["a reply whose thread isn't known", replyDraftKey("gone"), { offline: true }],
  ])("opens the drawer on %s", async (_name, key, review) => {
    show({
      review: { conversation: [comment("IC_9", "was", 1, editable)], ...review },
      drafts: { [fileDraftKey(PATH)]: "another", [key]: "retry kept" },
    });
    await go("retry kept");
    const drawer = await screen.findByRole("dialog", { name: "Review" });
    const kept = within(drawer)
      .getAllByRole("listitem")
      .find(({ textContent }) => textContent?.includes("retry kept"))!;
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(kept).getByRole("button", { name: /^Copy draft/ }),
      ),
    );
    expect(within(kept).getByRole("button", { name: /^Discard draft/ })).toBeTruthy();
    expect(selectSearchOpen(useUi.getState())).toBe(true);
    // Opened again by its own button, it starts at the top as always.
    act(() => useUi.setState({ drawerOpen: false }));
    await settle();
    expect(document.activeElement).toBe(input());
    act(() => useUi.setState({ drawerOpen: true }));
    await settle();
    expect(document.activeElement?.textContent).toBe("Close");
  });
});

describe("going to an artifact", () => {
  it("asks the Artifacts tab for the version that matched", async () => {
    const list = makeArtifactsPayload([
      makeArtifact({ newest: makeArtifactVersion({ fingerprint: "f2", title: "Report" }) }),
    ]);
    show({ query: "retry" });
    act(() => {
      queryClient.setQueryData(artifactsNewestKey(fixtureRef), list);
      queryClient.setQueryData(artifactsKey(fixtureRef, "head"), list);
      input().focus();
      openDiscussionResult(
        rowTo({
          kind: "artifact",
          key: "art1",
          fingerprint: "f2",
          line: 1,
          context: { from: 1, lines: ["retry"], match: { start: 0, end: 5, partial: false } },
        }),
        { text: "retry", matchCase: false, wholeWord: false, regex: false },
      );
    });
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "artifacts" });
    expect(await screen.findByRole("region", { name: "Open artifact" })).toBeTruthy();
    expect(
      requests.filter((url) => url.includes("/content")).every((url) => url.includes("f2")),
    ).toBe(true);
    searchKeepsFocus();
  });
});
