// Going to a result of the Discussion search: through the search panel's own keys, into the
// Conversation pane, the diff, the review drawer and the Artifacts tab as the app shows them.

import { createContext, useContext } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationCommentPayload, ReviewPayload } from "@purr/api-types";

import {
  discardDraft,
  dropAwaitedNoteForm,
  jumpToNote,
  jumpToSearchResult,
  jumpToThread,
  openDiscussionResult,
} from "./actions.ts";
import { DiffPane } from "./components/DiffPane.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { ReviewBar } from "./components/ReviewBar.tsx";
import { SearchPanel } from "./components/SearchPanel.tsx";
import { conversationFind } from "./lib/conversationFind.ts";
import { FULL_CONTEXT } from "./lib/diff.ts";
import { claimDraftFocus, takesFocusOnMount } from "./lib/draftFocus.ts";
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
import { artifactContentKey, artifactsKey, artifactsNewestKey } from "./queries/keys.ts";
import { diffQuery } from "./queries/diff.ts";
import { diffKey, notesKey, reviewKey, sessionKey } from "./queries.ts";
import { clearFlashTimer } from "./reviewNavigation.ts";
import {
  openArtifact,
  openNoteForm,
  openSearch,
  setInspectorTab,
  toggleInspector,
  unfinishedNoteKey,
  updateSearch,
  useUi,
  type UnfinishedPlace,
} from "./store.ts";
import {
  capabilitiesWithout,
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
  makeArtifactVersion,
  makeCommit,
  makeComment,
  makeConversationComment,
  makeFile,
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

/** Whether the sign-in screen has the PR's place. */
const SignedOut = createContext(false);

const App = () => {
  const inspector = useUi((state) => state.inspector.open);
  const inCommitTab = useUi((state) => state.activeCommit !== null);
  const signedOut = useContext(SignedOut);
  const active = useUi((state) => state.panels.active);
  if (inCommitTab || signedOut) return null;
  return (
    <>
      <DiffPane panelId={active} />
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
  readonly session?: Parameters<typeof makeSession>[0];
}

const setReview = (review: Partial<ReviewPayload>): void => {
  setSeededReview(fixtureRef, makeReview(review));
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview(review));
};

const show = ({
  query = "retry",
  body = "",
  review = {},
  notes = [],
  drafts,
  session: overrides,
}: Shown): ReturnType<typeof render> => {
  const session = makeSession(overrides);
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
  return render(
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
/** Does `act_`, then lets `ms` go by at once. */
const elapse = async (ms: number, act_: () => void): Promise<void> => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    act_();
    await act(() => vi.advanceTimersByTimeAsync(ms));
  } finally {
    vi.useRealTimers();
  }
};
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

  it.each([true, false])(
    "closes the review drawer it was opened from on that reply (pane shown before: %s)",
    async (shown) => {
      if (shown) {
        useUi.setState({ inspector: { open: true, tab: "convo" }, conversationOpen: true });
      }
      show({ drafts: { [conversationDraftKey()]: "retry said" } });
      act(() => input().focus());
      act(() => useUi.setState({ drawerOpen: true }));
      const drawer = await screen.findByRole("dialog", { name: "Review" });
      const row = within(drawer).getByRole("button", {
        name: /^(?!Edit|Copy|Discard).*retry said/,
      });
      act(() => row.focus());
      fireEvent.click(row);
      await settle();
      expect(screen.queryByRole("dialog", { name: "Review" })).toBeNull();
      expect(document.activeElement).toBe(editorWith("retry said", "[data-conversation-reply]")());
    },
  );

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

  it("focuses a line comment opened from the review drawer, which gives the focus back", async () => {
    show({ drafts: { [lineDraftKey(PATH, "RIGHT", 3)]: "retry line" } });
    act(() => input().focus());
    act(() => useUi.setState({ drawerOpen: true }));
    const drawer = await screen.findByRole("dialog", { name: "Review" });
    const row = within(drawer).getByRole("button", { name: /^(?!Edit|Copy|Discard).*retry line/ });
    act(() => row.focus());
    fireEvent.click(row);
    const editor = editorWith("retry line", inDiff);
    await waitFor(() => expect(editor()).not.toBeNull());
    await settle();
    expect(document.activeElement).toBe(editor());
    expect(takesFocusOnMount(lineDraftKey(PATH, "RIGHT", 3), true)).toBe(false);
  });

  it.each<[string, Record<string, string>, string, Partial<ReviewPayload>]>([
    ["a line comment", { [lineDraftKey(PATH, "RIGHT", 3)]: "retry it" }, inDiff, {}],
    ["a file comment", { [fileDraftKey(PATH)]: "retry it" }, inDiff, {}],
    ["a reply", { [replyDraftKey(thread.id)]: "retry it" }, inDiff, { threads: [thread] }],
    [
      "a comment's edit",
      { [editDraftKey("b")]: "retry it" },
      "[data-conversation-pane]",
      { conversation: [comment("b", "was", 2, editable)] },
    ],
    ["the conversation's reply", { conversation: "retry it" }, "[data-conversation-reply]", {}],
  ])("shows and focuses the text of %s left on Preview", async (_name, drafts, surface, review) => {
    show({ review, drafts });
    const editor = editorWith("retry it", surface);
    await go("retry it");
    await waitFor(() => expect(document.activeElement).toBe(editor()));
    const tabs = within(editor()!.closest<HTMLElement>("[data-md-editor]")!);
    fireEvent.click(tabs.getByRole("button", { name: "Preview" }));
    act(() => input().focus());
    await settle();
    enter();
    await waitFor(() => expect(document.activeElement).toBe(editor()));
    expect(tabs.getByRole("button", { name: "Write" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("goes to a new file comment", async () => {
    show({ drafts: { [fileDraftKey(PATH)]: "retry file" } });
    await opensEditor("retry file", editorWith("retry file", inDiff));
  });

  describe("whose diff is slow to load", () => {
    const SLOW = "src/slow.ts";
    const slowThread = makeThread({
      id: "slow",
      path: SLOW,
      line: 3,
      comments: [makeComment({ id: "sc", body: "was", ...editable })],
    });
    const kinds: [string, string][] = [
      ["a reply", replyDraftKey("slow")],
      ["a new line comment", lineDraftKey(SLOW, "RIGHT", 3)],
      ["a new file comment", fileDraftKey(SLOW)],
      ["a thread comment's edit", editDraftKey("sc")],
    ];
    const start = async (key: string): Promise<void> => {
      useUi.setState({ inspector: { open: true, tab: "convo" }, conversationOpen: true });
      show({
        session: { headFiles: [makeFile(PATH), makeFile(SLOW)] },
        review: { threads: [slowThread] },
        drafts: { [key]: "retry slow" },
      });
      await go("retry slow");
      await settle();
      expect(useUi.getState().path).toBe(SLOW);
    };
    const answer = async (): Promise<HTMLElement> => {
      const [file] = DIFF.files;
      const diff = {
        ...DIFF,
        files: [{ ...file, oldPath: SLOW, path: SLOW, displayPath: SLOW }],
      };
      act(() => {
        for (const context of [3, FULL_CONTEXT]) {
          queryClient.setQueryData(
            diffKey(fixtureRef, "unbound", "head", SLOW, context, true),
            diff,
          );
        }
      });
      const editor = editorWith("retry slow", inDiff);
      await waitFor(() => expect(editor()).not.toBeNull());
      await settle();
      return editor()!;
    };

    it.each(kinds)("focuses %s once it lands", async (_name, key) => {
      await start(key);
      // The Enter's own release, and its repeats, aren't the reader moving on.
      fireEvent.keyDown(input(), { key: "Enter", repeat: true, isComposing: true });
      fireEvent.keyUp(input(), { key: "Enter" });
      const editor = await answer();
      await waitFor(() => expect(document.activeElement).toBe(editor));
    });

    const meanwhile: [string, () => HTMLElement][] = [
      [
        "typing on in the search",
        () => {
          fireEvent.keyDown(input(), { key: "x" });
          return input();
        },
      ],
      [
        "pasting in the search",
        () => {
          fireEvent.input(input());
          return input();
        },
      ],
      [
        "a press on blank space",
        () => {
          // The browser takes the focus from the input, and gives it to nothing.
          fireEvent.pointerDown(document.body);
          act(() => input().blur());
          return document.body;
        },
      ],
      [
        "scrolling by wheel",
        () => {
          fireEvent.wheel(document.body, { deltaY: 40 });
          return input();
        },
      ],
      [
        "scrolling by touch",
        () => {
          fireEvent.touchMove(document.body);
          return input();
        },
      ],
      [
        "focus on a button",
        () => {
          const button = screen.getByRole("button", { name: "Close search" });
          act(() => button.focus());
          return button;
        },
      ],
      [
        "focus in the reply box",
        () => {
          const reply = screen.getByPlaceholderText("Leave a comment on the conversation…");
          act(() => reply.focus());
          return reply;
        },
      ],
    ];
    it.each(
      kinds.flatMap(([kind, key]) =>
        meanwhile.map(([what, act_]) => [kind, what, key, act_] as const),
      ),
    )("lands on %s without taking the focus after %s", async (_kind, _what, key, move) => {
      await start(key);
      const held = move();
      await answer();
      expect(document.activeElement).toBe(held);
    });

    it("focuses that draft, not another edit that mounts with it", async () => {
      const other = makeThread({
        id: "other",
        path: SLOW,
        line: 4,
        comments: [makeComment({ id: "oc", body: "was", ...editable })],
      });
      show({
        session: { headFiles: [makeFile(PATH), makeFile(SLOW)] },
        review: { threads: [slowThread, other] },
        drafts: { [editDraftKey("sc")]: "retry slow", [editDraftKey("oc")]: "half done" },
      });
      await go("retry slow");
      await settle();
      const editor = await answer();
      expect(editorWith("half done", inDiff)()).not.toBeNull();
      expect(document.activeElement).toBe(editor);
    });

    it("owes nothing on another PR", () => {
      show({});
      const focus = claimDraftFocus("a draft");
      focus.opened();
      expect(takesFocusOnMount("a draft", false)).toBe(true);
      act(() => useUi.setState({ pr: { ...fixtureRef, locator: "other", number: 8 } }));
      expect(takesFocusOnMount("a draft", false)).toBe(false);
    });

    /** A press and its click, as a pointer makes them. */
    const press = (target: Element, modifiers = {}, detail = 1): void => {
      fireEvent.pointerDown(target, modifiers);
      fireEvent.mouseDown(target, modifiers);
      fireEvent.pointerUp(target, modifiers);
      fireEvent.mouseUp(target, modifiers);
      fireEvent.click(target, { ...modifiers, detail });
    };
    it.each<[string, (row: Element) => void]>([
      [
        "a double-click",
        (row) => {
          press(row);
          press(row, {}, 2);
          fireEvent.doubleClick(row, { detail: 2 });
        },
      ],
      ["a ctrl-click", (row) => press(row, { ctrlKey: true })],
    ])("focuses the editor after %s", async (_name, open) => {
      show({
        session: { headFiles: [makeFile(PATH), makeFile(SLOW)] },
        drafts: { [lineDraftKey(SLOW, "RIGHT", 3)]: "retry slow" },
      });
      await select("retry slow");
      open(screen.getByRole("option", { name: /retry slow/ }));
      const editor = await answer();
      await waitFor(() => expect(document.activeElement).toBe(editor));
    });

    it.each(kinds)("focuses %s whose diff takes 10 s, for an idle reader", async (_name, key) => {
      await start(key);
      await elapse(10_000, enter);
      const editor = await answer();
      await waitFor(() => expect(document.activeElement).toBe(editor));
    });

    it.each(kinds)("lands on %s without the focus after far too long", async (_name, key) => {
      await start(key);
      // The landing's own wait is up, and the focus's after it.
      await elapse(40_000, enter);
      await answer();
      expect(document.activeElement).toBe(input());
    });

    it("lands without taking the focus after a press, when asked from the review drawer", async () => {
      show({
        session: { headFiles: [makeFile(PATH), makeFile(SLOW)] },
        drafts: { [lineDraftKey(SLOW, "RIGHT", 3)]: "retry slow" },
      });
      act(() => input().focus());
      act(() => useUi.setState({ drawerOpen: true }));
      const drawer = await screen.findByRole("dialog", { name: "Review" });
      const row = within(drawer).getByRole("button", {
        name: /^(?!Edit|Copy|Discard).*retry slow/,
      });
      act(() => row.focus());
      fireEvent.click(row);
      await settle();
      expect(document.activeElement).toBe(input());
      const button = screen.getByRole("button", { name: "Close search" });
      fireEvent.pointerDown(button);
      act(() => button.focus());
      await answer();
      expect(document.activeElement).toBe(button);
    });

    it("still focuses a composer the reader opens afterwards", async () => {
      await start(replyDraftKey("slow"));
      fireEvent.keyDown(input(), { key: "x" });
      await answer();
      act(() => useUi.setState({ replyTo: null }));
      await waitFor(() => expect(editorWith("retry slow", inDiff)()).toBeNull());
      act(() => useUi.setState({ replyTo: "slow" }));
      await waitFor(() => expect(document.activeElement).toBe(editorWith("retry slow", inDiff)()));
    });

    it("stops listening once the draft has the focus or the reader has moved on", async () => {
      const live = new Set<unknown>();
      const add = document.addEventListener.bind(document);
      vi.spyOn(document, "addEventListener").mockImplementation(
        (type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
          const signal =
            typeof options === "object" && options !== null && "signal" in options
              ? options.signal
              : undefined;
          if (signal instanceof AbortSignal) {
            live.add(signal);
            signal.addEventListener("abort", () => live.delete(signal));
          }
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- passed on as given
          add(type, listener, options as AddEventListenerOptions);
        },
      );
      await start(replyDraftKey("slow"));
      expect(live.size).toBe(1);
      fireEvent.keyDown(input(), { key: "x" });
      expect(live.size).toBe(0);
      enter();
      await answer();
      expect(live.size).toBe(0);
    });
  });

  it("focuses a comment's edit again when its discard is undone", async () => {
    show({
      review: { conversation: [comment("b", "was", 2, editable)] },
      drafts: { [editDraftKey("b")]: "retry edited" },
    });
    const editor = editorWith("retry edited", "[data-conversation-pane]");
    await go("retry edited");
    await waitFor(() => expect(document.activeElement).toBe(editor()));
    act(() => discardDraft(editDraftKey("b")));
    await waitFor(() => expect(pane().querySelectorAll("textarea")).toHaveLength(1));
    act(() => useUi.getState().toast!.action!.run());
    await waitFor(() => expect(editor()).not.toBeNull());
    expect(document.activeElement).toBe(editor());
  });

  it.each<[string, () => void, (text: string) => HTMLElement]>([
    [
      "the review drawer",
      () => useUi.setState({ drawerOpen: true }),
      (text) => {
        const row = within(screen.getByRole("dialog", { name: "Review" }))
          .getAllByRole("listitem")
          .find(({ textContent }) => textContent?.includes(text));
        return within(row!).getByRole("button", { name: /^Edit draft/ });
      },
    ],
    [
      "the Inbox",
      () => setInspectorTab("inbox"),
      (text) => {
        const head = [...document.querySelectorAll<HTMLElement>("[data-inbox-item-head]")].find(
          ({ textContent }) => textContent?.includes(text),
        );
        return head!;
      },
    ],
  ])("leaves an edit in %s to focus its own editor afterwards", async (_name, open, buttonFor) => {
    show({
      drafts: {
        [lineDraftKey(PATH, "RIGHT", 3)]: "retry line",
        [fileDraftKey(PATH)]: "other file",
      },
    });
    await go("retry line");
    await waitFor(() => expect(document.activeElement).toBe(editorWith("retry line", inDiff)()));
    act(open);
    await settle();
    for (const text of ["other file", "retry line"]) {
      const button = buttonFor(text);
      fireEvent.pointerDown(button);
      act(() => button.focus());
      fireEvent.click(button);
      const surface = (): Element | undefined =>
        [...document.querySelectorAll("textarea")].find(
          (area) => area.value === text && !area.closest(inDiff),
        );
      await waitFor(() => expect(surface()).toBeDefined());
      expect(document.activeElement).toBe(surface());
    }
  });

  describe("on the row of another that is open", () => {
    const line = lineDraftKey(PATH, "RIGHT", 4);
    const range = lineDraftKey(PATH, "RIGHT", 4, 3);
    const meta = {
      [line]: { scope: "head", oldPath: PATH },
      [range]: {
        scope: "head",
        oldPath: PATH,
        revs: { left: "base-sha", right: "head-sha", leftCommit: null },
      },
    };
    const texts: Record<string, string> = { [line]: "retry one", [range]: "retry both" };
    const openers: [string, (text: string) => Promise<void>][] = [
      ["a search result", (text) => go(text)],
      [
        "the review drawer",
        async (text) => {
          act(() => useUi.setState({ drawerOpen: true }));
          const drawer = await screen.findByRole("dialog", { name: "Review" });
          fireEvent.click(
            within(drawer).getByRole("button", {
              name: new RegExp(`^(?!Edit|Copy|Discard).*${text}`),
            }),
          );
        },
      ],
      [
        "the Inbox",
        (text) => {
          act(() => setInspectorTab("inbox"));
          const head = [...document.querySelectorAll<HTMLElement>("[data-inbox-item-head]")].find(
            ({ textContent }) => textContent?.includes(text),
          )!;
          fireEvent.click(within(head.parentElement!).getByRole("button", { name: /^Open in/ }));
          return Promise.resolve();
        },
      ],
    ];
    const cases = openers.flatMap(([from, open]) =>
      (["split", "unified"] as const).flatMap((view) =>
        [
          [line, range],
          [range, line],
        ].map(([first, second]) => ({ from, open, view, first: first!, second: second! })),
      ),
    );
    it.each(cases)(
      "keeps both texts from $from ($view, $first first)",
      async ({ open, view, first, second }) => {
        useUi.setState({ view, draftMeta: meta });
        show({ drafts: texts });
        const editor = (): HTMLTextAreaElement | null =>
          document.querySelector(`${inDiff} [data-draft="true"] textarea`);
        await open(texts[first]!);
        await waitFor(() => expect(editor()?.value).toBe(texts[first]));
        await settle();
        // Typed on, and never blurred: the editor's own end has to keep it.
        editor()!.value = "typed on";
        await open(texts[second]!);
        await waitFor(() => expect(editor()?.value).toBe(texts[second]));
        await settle();
        act(() => editor()!.focus());
        fireEvent.blur(editor()!);
        expect(useUi.getState().drafts).toEqual({
          [first]: "typed on",
          [second]: texts[second],
        });
        expect(useUi.getState().draftMeta).toEqual(meta);
      },
    );
  });

  it("keeps both texts of two files' comments, one opened straight after the other", async () => {
    const OTHER = "src/other.ts";
    const drafts = { [fileDraftKey(PATH)]: "retry one", [fileDraftKey(OTHER)]: "retry other" };
    show({ session: { headFiles: [makeFile(PATH), makeFile(OTHER)] }, drafts });
    const [file] = DIFF.files;
    for (const context of [3, FULL_CONTEXT]) {
      queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", OTHER, context, true), {
        ...DIFF,
        files: [{ ...file, oldPath: OTHER, path: OTHER, displayPath: OTHER }],
      });
    }
    const editor = (): HTMLTextAreaElement | null =>
      document.querySelector("[data-file-comment-composer] textarea");
    await go("retry one");
    await waitFor(() => expect(editor()?.value).toBe("retry one"));
    editor()!.value = "typed on";
    await go("retry other");
    await waitFor(() => expect(editor()?.value).toBe("retry other"));
    await settle();
    expect(useUi.getState().drafts).toEqual({ ...drafts, [fileDraftKey(PATH)]: "typed on" });
  });

  it("forgets an undone discard's focus when its editor doesn't show in time", async () => {
    useUi.setState({ inspector: { open: false, tab: "convo" }, conversationOpen: false });
    show({
      review: { conversation: [comment("b", "was", 2, editable)] },
      drafts: { [editDraftKey("b")]: "retry edited" },
    });
    act(() => discardDraft(editDraftKey("b")));
    const undo = useUi.getState().toast!.action!;
    await elapse(40_000, () => {
      act(() => input().focus());
      act(() => undo.run());
    });
    act(() => setInspectorTab("convo", { focus: false }));
    await waitFor(() =>
      expect(editorWith("retry edited", "[data-conversation-pane]")()).not.toBeNull(),
    );
    expect(document.activeElement).toBe(input());
  });

  it("opens the drawer on a review's edit where the provider can't edit reviews", async () => {
    show({
      session: { capabilities: capabilitiesWithout("reviewEdits") },
      review: { timeline: [makeTimelineReview({ id: "R", body: "was", ...editable })] },
      drafts: { [editDraftKey("R")]: "retry edited" },
    });
    await go("retry edited");
    const drawer = await screen.findByRole("dialog", { name: "Review" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(drawer).getByRole("button", { name: /^Copy draft/ }),
      ),
    );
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

describe("going to a note still being typed", () => {
  const NOW = "blob-now";
  const THEN = "blob-then";
  const GONE = "src/gone.ts";
  const place = (overrides: Partial<UnfinishedPlace> = {}): UnfinishedPlace => ({
    path: PATH,
    side: "RIGHT",
    line: 3,
    content: NOW,
    ...overrides,
  });
  const keyOf = (on: UnfinishedPlace): string => unfinishedNoteKey({ kind: "note", on });
  const typed = (name: string) => ({ name, body: "" });
  const texts = (): Record<string, string> =>
    Object.fromEntries(
      Object.entries(useUi.getState().unfinishedNotes).map(([key, { name }]) => [key, name]),
    );
  const nameField = (): HTMLInputElement | null =>
    document.querySelector("[data-panel-id] [data-note-form] input");

  const seedDiff = (scope: string, oldBlob: string, newBlob: string): void => {
    const [file] = DIFF.files;
    for (const context of [3, FULL_CONTEXT]) {
      queryClient.setQueryData(diffKey(fixtureRef, "unbound", scope, PATH, context, true), {
        ...DIFF,
        files: [{ ...file, oldBlob, newBlob }],
      });
    }
  };
  /** The file reads `NOW` in All changes and `THEN` in the commit `c1`. */
  const showNotes = (notes: readonly [UnfinishedPlace, string][]): void => {
    useUi.setState({
      unfinishedNotes: Object.fromEntries(notes.map(([on, name]) => [keyOf(on), typed(name)])),
    });
    show({
      session: {
        headFiles: [makeFile(PATH, { blob: NOW }), makeFile("src/slow.ts", { blob: NOW })],
        commits: [
          makeCommit({ oid: "c1", left: "base-sha", files: [makeFile(PATH, { blob: THEN })] }),
        ],
      },
    });
    act(() => {
      seedDiff("head", "blob-base", NOW);
      seedDiff("c1", "blob-base", THEN);
    });
  };

  it.each(["split", "unified"] as const)(
    "shows its form on the line, with the focus (%s view)",
    async (view) => {
      useUi.setState({ view });
      showNotes([[place(), "retry typed"]]);
      await go("retry typed");
      await waitFor(() => expect(nameField()?.value).toBe("retry typed"));
      await waitFor(() => expect(document.activeElement).toBe(nameField()));
      expect(useUi.getState()).toMatchObject({ scope: "head", path: PATH, flashLine: "RIGHT:3" });
      expect(selectSearchOpen(useUi.getState())).toBe(true);
      await settle();
      // Again, with the form there already.
      const mounted = nameField();
      act(() => input().focus());
      await settle();
      enter();
      await waitFor(() => expect(document.activeElement).toBe(mounted));
      expect(nameField()).toBe(mounted);
    },
  );

  it("opens in a split, as a saved note does", async () => {
    showNotes([[place(), "retry typed"]]);
    await go("retry typed", { ctrlKey: true });
    await waitFor(() => expect(nameField()?.value).toBe("retry typed"));
    expect(useUi.getState().panels.panels).toHaveLength(2);
  });

  it("goes to the revision that reads as it did", async () => {
    showNotes([[place({ content: THEN }), "retry earlier"]]);
    await go("retry earlier");
    await waitFor(() => expect(nameField()?.value).toBe("retry earlier"));
    expect(useUi.getState()).toMatchObject({ scope: "c1", flashLine: "RIGHT:3" });
    await waitFor(() => expect(document.activeElement).toBe(nameField()));
  });

  it("finds a left line by the blob its diff has there", async () => {
    showNotes([[place({ side: "LEFT", content: "blob-base" }), "retry left"]]);
    await go("retry left");
    await waitFor(() => expect(nameField()?.value).toBe("retry left"));
    expect(useUi.getState().flashLine).toBe("LEFT:3");
  });

  it.each([
    ["whose line reads otherwise in every revision", place({ content: "blob-lost" })],
    ["on a left line that reads otherwise", place({ side: "LEFT", content: "blob-lost" })],
    ["whose file has gone", place({ path: GONE })],
  ])("says so and keeps the text of one %s", async (_name, on) => {
    showNotes([[on, "retry lost"]]);
    await go("retry lost");
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe(
        `${on.path}:3 isn't in this pull request's changes as it was when you wrote there. Your unsaved note is kept.`,
      ),
    );
    await settle();
    expect(nameField()).toBeNull();
    expect(useUi.getState()).toMatchObject({ scope: "head", path: PATH, noteForm: null });
    expect(texts()).toEqual({ [keyOf(on)]: "retry lost" });
    searchKeepsFocus();
  });

  it("says nothing of a line looked for when the reader has gone elsewhere", async () => {
    const on = place({ side: "LEFT" });
    showNotes([[on, "retry left"]]);
    let refuse = (): void => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            refuse = () => resolve(new Response(JSON.stringify({ error: "no" }), { status: 400 }));
          }),
      ),
    );
    queryClient.removeQueries({
      queryKey: diffKey(fixtureRef, "unbound", "head", PATH, FULL_CONTEXT, true),
    });
    await go("retry left");
    act(() =>
      jumpToSearchResult(
        makeSearchResult({ kind: "add", path: PATH, line: 2, side: "RIGHT", text: "two" }),
        { scope: "head", revs: { left: "base-sha", right: "head-sha" } },
      ),
    );
    refuse();
    await settle();
    expect(useUi.getState().toast).toBeNull();
    expect(useUi.getState().noteForm).toBeNull();
  });

  it.each([
    ["another line", place({ line: 4 }), "head"],
    ["the same line of another revision", place(), "c1"],
  ])("keeps the text of a form open on %s", async (_name, other, scope) => {
    const on = place(scope === "c1" ? { content: THEN } : {});
    showNotes([[on, "retry typed"]]);
    act(() => openNoteForm(other.side, other.line));
    await waitFor(() => expect(nameField()).not.toBeNull());
    fireEvent.change(nameField()!, { target: { value: "half typed" } });
    await go("retry typed");
    await waitFor(() => expect(nameField()?.value).toBe("retry typed"));
    await waitFor(() => expect(document.activeElement).toBe(nameField()));
    fireEvent.change(nameField()!, { target: { value: "retry typed on" } });
    expect(texts()).toEqual({ [keyOf(on)]: "retry typed on", [keyOf(other)]: "half typed" });
  });

  it.each([true, false])(
    "takes the focus as a slow diff shows it, unless the reader moved on (idle: %s)",
    async (idle) => {
      const SLOW = "src/slow.ts";
      showNotes([[place({ path: SLOW }), "retry slow"]]);
      await go("retry slow");
      await settle();
      expect(nameField()).toBeNull();
      if (!idle) fireEvent.keyDown(input(), { key: "x" });
      const [file] = DIFF.files;
      act(() => {
        for (const context of [3, FULL_CONTEXT]) {
          queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", SLOW, context, true), {
            ...DIFF,
            files: [{ ...file, oldPath: SLOW, path: SLOW, displayPath: SLOW, newBlob: NOW }],
          });
        }
      });
      await waitFor(() => expect(nameField()?.value).toBe("retry slow"));
      await settle();
      expect(document.activeElement).toBe(idle ? nameField() : input());
    },
  );

  it.each([
    ["split", true],
    ["unified", true],
    ["split", false],
    ["unified", false],
  ] as const)(
    "isn't shown beside another revision's rows while its own load (%s view, idle: %s)",
    async (view, idle) => {
      useUi.setState({ view });
      showNotes([[place({ content: THEN }), "retry earlier"]]);
      const [file] = DIFF.files;
      const [hunk] = file!.hunks;
      queryClient.removeQueries({
        queryKey: diffKey(fixtureRef, "unbound", "c1", PATH, FULL_CONTEXT, true),
      });
      await waitFor(() => expect(screen.getAllByText("three").length).toBeGreaterThan(0));
      await go("retry earlier");
      await settle();
      expect(useUi.getState().scope).toBe("c1");
      expect(screen.getAllByText("three").length).toBeGreaterThan(0);
      expect(nameField()).toBeNull();
      searchKeepsFocus();
      if (!idle) fireEvent.keyDown(input(), { key: "x" });
      act(() => {
        queryClient.setQueryData(diffKey(fixtureRef, "unbound", "c1", PATH, FULL_CONTEXT, true), {
          ...DIFF,
          files: [
            {
              ...file,
              oldBlob: "blob-base",
              newBlob: THEN,
              hunks: [
                {
                  ...hunk,
                  lines: hunk!.lines.map((line) =>
                    line.text === "three" ? { ...line, text: "third" } : line,
                  ),
                },
              ],
            },
          ],
        });
      });
      await waitFor(() => expect(nameField()?.value).toBe("retry earlier"));
      expect(screen.queryByText("three")).toBeNull();
      expect(screen.getAllByText("third").length).toBeGreaterThan(0);
      await settle();
      expect(document.activeElement).toBe(idle ? nameField() : input());
    },
  );

  it.each([true, false])(
    "opens in the diff when its form is open in the trace search covers (split: %s)",
    async (split) => {
      showNotes([[place(), "retry typed"]]);
      act(() =>
        useUi.setState({
          noteForm: { ...place(), panelId: "rabbit-hole" },
        }),
      );
      await settle();
      expect(nameField()).toBeNull();
      await go("retry typed", { ctrlKey: split });
      await waitFor(() => expect(nameField()?.value).toBe("retry typed"));
      await waitFor(() => expect(document.activeElement).toBe(nameField()));
      expect(texts()).toEqual({ [keyOf(place())]: "retry typed" });
    },
  );

  it.each([
    ["the file reads otherwise", true],
    ["the file has gone", false],
  ])("gives up a form whose rows never come, and says so: %s", async (_name, holds) => {
    const on = place({ content: THEN });
    showNotes([[on, "retry earlier"]]);
    const key = diffKey(fixtureRef, "unbound", "c1", PATH, FULL_CONTEXT, true);
    queryClient.removeQueries({ queryKey: key });
    const answer = Promise.withResolvers<Response>();
    const others = fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: RequestInfo | URL, init?: RequestInit) =>
        (url instanceof Request ? url.url : String(url)).includes("/diff?")
          ? answer.promise
          : others(url, init),
      ),
    );
    await go("retry earlier");
    await settle();
    expect(useUi.getState()).toMatchObject({ scope: "c1", toast: null });
    expect(useUi.getState().noteForm).not.toBeNull();
    const [file] = DIFF.files;
    const pushed = {
      ...DIFF,
      files: holds ? [{ ...file, oldBlob: "blob-base", newBlob: "blob-pushed" }] : [],
    };
    await act(async () =>
      answer.resolve(
        new Response(JSON.stringify(pushed), { headers: { "content-type": "application/json" } }),
      ),
    );
    await waitFor(() => expect(useUi.getState().noteForm).toBeNull());
    expect(useUi.getState().toast?.message).toBe(
      `${PATH}:3 isn't in this pull request's changes as it was when you wrote there. Your unsaved note is kept.`,
    );
    expect(nameField()).toBeNull();
    expect(texts()).toEqual({ [keyOf(on)]: "retry earlier" });
    expect(screen.getByRole("option", { name: /retry earlier/ })).toBeTruthy();
  });

  it("waits for a diff that is being asked for again", async () => {
    showNotes([[place({ content: THEN }), "retry earlier"]]);
    const key = diffKey(fixtureRef, "unbound", "c1", PATH, FULL_CONTEXT, true);
    const [file] = DIFF.files;
    const reads = (newBlob: string) => ({
      ...DIFF,
      files: [{ ...file, oldBlob: "blob-base", newBlob }],
    });
    act(() => void queryClient.setQueryData(key, reads("blob-older")));
    const asked = diffQuery(fixtureRef, "unbound", "c1", PATH, FULL_CONTEXT, true);
    void queryClient.prefetchQuery({ ...asked, staleTime: 0 });
    expect(queryClient.getQueryState(key)?.fetchStatus).toBe("fetching");
    await go("retry earlier");
    await settle();
    expect(nameField()).toBeNull();
    expect(useUi.getState()).toMatchObject({ scope: "c1", toast: null });
    act(() => void queryClient.setQueryData(key, reads(THEN)));
    await waitFor(() => expect(nameField()?.value).toBe("retry earlier"));
  });

  it("isn't given up for what another pane's file reads", async () => {
    const SLOW = "src/slow.ts";
    showNotes([[place({ path: SLOW }), "retry slow"]]);
    act(() => seedDiff("head", "blob-base", "blob-other"));
    await go("retry slow", { ctrlKey: true });
    await settle();
    const [first, second] = useUi.getState().panels.panels;
    expect(first?.path).toBe(PATH);
    expect(second?.path).toBe(SLOW);
    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane panelId={first!.id} />
      </QueryClientProvider>,
    );
    await settle();
    expect(screen.getAllByText("three").length).toBeGreaterThan(0);
    expect(useUi.getState()).toMatchObject({ path: SLOW, toast: null });
    expect(useUi.getState().noteForm).not.toBeNull();
  });

  it("gives up only a form that waits", () => {
    act(() => openNoteForm("RIGHT", 3));
    act(() => dropAwaitedNoteForm());
    expect(useUi.getState()).toMatchObject({ noteForm: { side: "RIGHT", line: 3 }, toast: null });
  });

  it("finds a line of a deleted file, which has no path on the right", async () => {
    showNotes([[place({ path: GONE, side: "LEFT", content: "blob-gone" }), "retry deleted"]]);
    const [file] = DIFF.files;
    act(() => {
      queryClient.setQueryData(
        sessionKey(fixtureRef),
        makeSession({ headFiles: [makeFile(PATH), makeFile(GONE, { status: "removed" })] }),
      );
      for (const context of [3, FULL_CONTEXT]) {
        queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", GONE, context, true), {
          ...DIFF,
          files: [
            {
              ...file,
              oldPath: GONE,
              path: null,
              displayPath: GONE,
              status: "removed",
              additions: 0,
              deletions: 3,
              oldBlob: "blob-gone",
              newBlob: null,
              hunks: [
                {
                  header: "",
                  oldStart: 1,
                  newStart: 0,
                  lines: ["un", "deux", "trois"].map((text, index) => ({
                    type: "del",
                    oldNumber: index + 1,
                    newNumber: null,
                    text,
                  })),
                },
              ],
            },
          ],
        });
      }
    });
    await go("retry deleted");
    await waitFor(() => expect(nameField()?.value).toBe("retry deleted"));
    expect(useUi.getState()).toMatchObject({ path: GONE, flashLine: "LEFT:3", toast: null });
    await waitFor(() => expect(document.activeElement).toBe(nameField()));
  });

  it("gives the focus to a form opened by hand on its line once it has closed", async () => {
    showNotes([[place(), "retry typed"]]);
    await go("retry typed");
    await waitFor(() => expect(document.activeElement).toBe(nameField()));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(nameField()).toBeNull());
    act(() => openNoteForm("RIGHT", 3));
    await waitFor(() => expect(nameField()).not.toBeNull());
    expect(document.activeElement).toBe(nameField());
  });

  it.each(["save", "dismiss"])("loses its row on %s", async (how) => {
    showNotes([[place(), "retry typed"]]);
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(makeNotes([])), {
            headers: { "content-type": "application/json" },
          }),
        ),
      ),
    );
    await go("retry typed");
    await waitFor(() => expect(nameField()).not.toBeNull());
    const row = screen.getByRole("option", { name: /retry typed/ });
    expect(row.textContent).toMatch(/src\/widget\.ts:3.*Draft.*Private/);
    fireEvent.click(screen.getByRole("button", { name: how === "save" ? "Add note" : "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
    expect(nameField()).toBeNull();
  });
});

/** What each destination reads, beside opening the same view by hand. */
describe("asking for no more than opening the view by hand", () => {
  const thread = makeThread({ path: PATH, line: 3, comments: [makeComment({ body: "retry" })] });
  const note = makeNote({ name: "retry note", line: 4 });
  const list = makeArtifactsPayload([
    makeArtifact({ selected: makeArtifactVersion({ fingerprint: "f2" }) }),
  ]);
  const content = {
    key: "art1",
    fingerprint: "f2",
    version: 1,
    tooLarge: false,
    format: "markdown",
    body: "retry",
  };
  const context = { from: 1, lines: ["retry"], match: { start: 0, end: 5, partial: false } };
  const cases: [string, DiscussionTarget, () => void][] = [
    [
      "a comment, with the pane closed",
      { kind: "conversation", item: "comment:b" },
      () => setInspectorTab("convo"),
    ],
    [
      "a loaded thread",
      { kind: "thread", thread, commentId: "PRRC_1" },
      () => jumpToThread(thread),
    ],
    ["a note", { kind: "note", note }, () => jumpToNote(note)],
    [
      "a cached artifact",
      {
        kind: "artifact",
        key: "art1",
        fingerprint: "f2",
        line: 1,
        span: { start: 0, end: 5 },
        context,
      },
      () => setInspectorTab("artifacts"),
    ],
  ];

  const reads = async (open: () => void): Promise<string[]> => {
    queryClient.clear();
    resetUi({ path: PATH, scope: "head", booted: true, hideWhitespace: true });
    queryClient.setQueryData(artifactsNewestKey(fixtureRef), list);
    queryClient.setQueryData(artifactsKey(fixtureRef, "head"), list);
    queryClient.setQueryData(artifactContentKey(fixtureRef, "art1", "f2", null), content);
    const { unmount } = show({ review: { conversation, threads: [thread] }, notes: [note] });
    await settle();
    requests = [];
    act(open);
    await settle();
    const asked = requests.toSorted();
    unmount();
    return asked;
  };

  it.each(cases)("%s", async (_name, target, byHand) => {
    const expected = await reads(byHand);
    const plain = { text: "retry", matchCase: false, wholeWord: false, regex: false };
    expect(await reads(() => openDiscussionResult(rowTo(target), plain))).toEqual(expected);
    // Neither a loaded thread's place nor a note's is asked for.
    if (target.kind === "thread" || target.kind === "note") expect(expected).toEqual([]);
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
          span: { start: 0, end: 5 },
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

  describe("whose list hasn't answered", () => {
    const target: DiscussionTarget = {
      kind: "artifact",
      key: "art1",
      fingerprint: "f2",
      line: 1,
      span: { start: 0, end: 5 },
      context: { from: 1, lines: ["retry"], match: { start: 0, end: 5, partial: false } },
    };
    const plain = { text: "retry", matchCase: false, wholeWord: false, regex: false };
    const thread = makeThread({ path: PATH, line: 3, comments: [makeComment({ body: "was" })] });
    const request = () => useUi.getState().artifactsOpenRequest;
    const refuseLists = (): void => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            new Response(JSON.stringify({ error: "no" }), {
              status: 400,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      );
    };
    const ask = async (): Promise<void> => {
      act(() => openDiscussionResult(rowTo(target), plain));
      await settle();
      expect(request()).not.toBeNull();
    };

    it.each<[string, boolean, () => void]>([
      ["another tab while it loads", false, () => setInspectorTab("notes")],
      ["another tab after it failed", true, () => setInspectorTab("notes")],
      ["closing the Inspector", false, () => toggleInspector()],
      ["another file", false, () => useUi.setState({ path: "src/other.ts" })],
      ["another scope", false, () => useUi.setState({ scope: "all" })],
      [
        "another PR",
        false,
        () => useUi.setState({ pr: { ...fixtureRef, locator: "other", number: 8 } }),
      ],
      [
        "a commit tab",
        false,
        () =>
          useUi.setState({
            activeCommit: { repoPath: "octo/purr", oid: "c1oid0000000000", tab: "tab-1" },
          }),
      ],
      [
        "another result",
        false,
        () => openDiscussionResult(rowTo({ kind: "thread", thread, commentId: "PRRC_1" }), plain),
      ],
    ])("is forgotten on %s", async (_name, fails, leave) => {
      show({ review: { threads: [thread] } });
      if (fails) refuseLists();
      await ask();
      if (fails) expect(await screen.findByText(/Couldn't load artifacts/)).toBeTruthy();
      act(leave);
      await waitFor(() => expect(request()).toBeNull());
    });

    it("takes back only its own request, not a newer one", async () => {
      show({});
      await ask();
      act(() => void openArtifact("art2"));
      act(() => useUi.setState({ path: "src/other.ts" }));
      await settle();
      expect(request()).toMatchObject({ key: "art2" });
    });

    it("is forgotten when the sign-in screen takes the PR's place", async () => {
      const { rerender } = show({});
      await ask();
      rerender(
        <QueryClientProvider client={queryClient}>
          <SignedOut value>
            <App />
          </SignedOut>
        </QueryClientProvider>,
      );
      await waitFor(() => expect(request()).toBeNull());
    });

    it("outlives the second mount StrictMode makes", async () => {
      configure({ reactStrictMode: true });
      try {
        show({});
        await ask();
      } finally {
        configure({ reactStrictMode: false });
      }
    });

    it("opens after Retry while the tab stays open", async () => {
      show({});
      refuseLists();
      await ask();
      await screen.findByText(/Couldn't load artifacts/);
      act(() => {
        queryClient.setQueryData(
          artifactsKey(fixtureRef, "head"),
          makeArtifactsPayload([
            makeArtifact({ newest: makeArtifactVersion({ fingerprint: "f2", title: "Report" }) }),
          ]),
        );
      });
      expect(await screen.findByRole("heading", { level: 4, name: "Report" })).toBeTruthy();
      expect(request()).toBeNull();
    });
  });
});
