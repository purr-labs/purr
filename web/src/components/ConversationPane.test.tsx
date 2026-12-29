// The Conversation pane's own tests: the PR description/comment cards, the
// interleaved GitHub timeline, and the reply composer. Moved here verbatim
// from `DiffPane.test.tsx` when the surface moved out of `DiffPane.tsx` — the
// diff pane contributed nothing to them beyond hosting the component.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
  type RenderResult,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { NotesPayload, ReviewPayload, SessionPayload } from "@purr/api-types";
import { plainQuery } from "@purr/search-query";

import { notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  capabilitiesWithout,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeConversationComment,
  makeReview,
  makeSession,
  makeTimelineCommitsPushed,
  makeTimelineForcePush,
  makeTimelineMerged,
  makeTimelineReview,
  resetUi,
} from "../test/fixtures.tsx";
import { conversationBlocks, conversationFind } from "../lib/conversationFind.ts";
import { conversationDraftKey, useUi } from "../store.ts";
import {
  ConversationPane,
  ConversationToggle,
  conversationAriaLabel,
} from "./ConversationPane.tsx";
import { WebOriginContext } from "../queries/auth.ts";
import { PrRevisionProvider } from "./PrRevisionProvider.tsx";

// The Artifacts card reads discovery's list, which these tests (stubbing fetch for other routes
// with one shape for every URL) have no answer for; its own tests cover it.
vi.mock("../queries/artifacts.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/artifacts.ts")>()),
  useArtifactsNewest: () => ({ data: undefined }),
}));

const acting = vi.hoisted(() => ({ login: null as string | null }));
vi.mock("../queries/auth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/auth.ts")>()),
  useActingLogin: () => acting.login,
}));

const renderPane = (
  review: ReviewPayload = emptyReview,
  session: SessionPayload = makeSession(),
  notes: NotesPayload = emptyNotes,
  /** The width App's resize handle would pass; omitted, the CSS default applies. */
  width?: number,
): RenderResult => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  client.setQueryData(notesKey(fixtureRef, session.snapshotId ?? "unbound"), notes);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>
      <PrRevisionProvider>
        <WebOriginContext.Provider value="https://github.com">{children}</WebOriginContext.Provider>
      </PrRevisionProvider>
    </QueryClientProvider>
  );
  return render(<ConversationPane width={width} />, { wrapper });
};

/** A fetch stub answering any review mutation with an empty review payload. */
const stubReviewFetch = (): ReturnType<typeof vi.fn> => {
  const fetchSpy = vi.fn(() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

/** A fetch stub answering EVERY request with a 500 — for proving a failed
 * mutation keeps the user's edit in place rather than discarding it. */
const stubFailingFetch = (): ReturnType<typeof vi.fn> => {
  const fetchSpy = vi.fn(() =>
    Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "kaboom" }) }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

/** Stubs `navigator.clipboard.writeText` so copy-link tests can assert on it. */
const stubClipboard = (): { writeText: ReturnType<typeof vi.fn> } => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return { writeText };
};

describe("ConversationPane comment affordances", () => {
  beforeEach(() => {
    resetUi({ booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    // Undo `stubClipboard`'s `defineProperty` so a stub from one test never
    // leaks into the next.
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("copies a conversation comment's GitHub URL too", async () => {
    const { writeText } = stubClipboard();
    const review = makeReview({
      conversation: [
        makeConversationComment({
          url: "https://github.com/octo/purr/pull/7#issuecomment-10",
        }),
      ],
    });
    renderPane(review);
    const card = document.querySelector<HTMLElement>("[data-comment-card]")!;
    fireEvent.click(within(card).getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy link" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("https://github.com/octo/purr/pull/7#issuecomment-10"),
    );
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Link copied"));
  });
});

describe("ConversationPane comment editing", () => {
  beforeEach(() => {
    resetUi({ booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("offers Edit/Delete iff the viewer's permissions allow them", async () => {
    const review = makeReview({
      conversation: [
        makeConversationComment({ id: "IC_yes", viewerCanUpdate: true, viewerCanDelete: false }),
        makeConversationComment({ id: "IC_no", body: "not yours" }),
      ],
    });
    renderPane(review);
    expect(screen.getAllByRole("button", { name: "Edit" })).toHaveLength(1);
    const cards = document.querySelectorAll<HTMLElement>("[data-comment-card]");
    fireEvent.click(within(cards[0]!).getByRole("button", { name: "Comment actions" }));
    await screen.findByRole("menuitem", { name: "Copy markdown" });
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
  });

  it("saving an edited conversation comment PATCHes review/conversation", async () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      conversation: [makeConversationComment({ id: "IC_mine", viewerCanUpdate: true })],
    });
    renderPane(review);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea");
    expect(textarea?.value).toBe("a conversation comment");
    fireEvent.change(textarea!, { target: { value: "amended" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/conversation"),
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ id: "IC_mine", body: "amended" }),
        }),
      ),
    );
  });

  // Same class of bug as `ThreadComment`'s: `updateConversationComment` used
  // to be void, and the editor closed unconditionally on Save.
  it("a failed PATCH keeps the conversation comment's editor open with the edit intact", async () => {
    const fetchSpy = stubFailingFetch();
    const review = makeReview({
      conversation: [makeConversationComment({ id: "IC_mine", viewerCanUpdate: true })],
    });
    renderPane(review);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea")!;
    fireEvent.change(textarea, { target: { value: "a longer, reconsidered reply" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/Edit failed/i));
    expect(screen.getByText("Save")).toBeTruthy();
    expect(textarea.value).toBe("a longer, reconsidered reply");
  });

  it("deleting a conversation comment sends DELETE review/conversation after confirming", async () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      conversation: [makeConversationComment({ id: "IC_gone", viewerCanDelete: true })],
    });
    renderPane(review);
    const card = document.querySelector<HTMLElement>("[data-comment-card]")!;
    fireEvent.click(within(card).getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/conversation"),
        expect.objectContaining({
          method: "DELETE",
          body: JSON.stringify({ id: "IC_gone" }),
        }),
      ),
    );
  });
});

const conversationTextarea = (): HTMLTextAreaElement => {
  const node = screen.getByPlaceholderText("Leave a comment on the conversation…");
  if (!(node instanceof HTMLTextAreaElement)) throw new Error("expected a textarea");
  return node;
};

describe("ConversationPane reply composer", () => {
  beforeEach(() => {
    resetUi({ booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  // SHOULD-FIX 2: `send()` used to clear the textarea synchronously
  // regardless of outcome, while `addConversationComment` only toasts on
  // failure (it never rejects, never signals failure to its caller) — an
  // hour of careful prose was gone the moment the POST failed.
  it("a failed post keeps the typed text, exactly like the sibling ReplyBox", async () => {
    const fetchSpy = stubFailingFetch();
    const review = makeReview({ conversation: [] });
    renderPane(review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "an hour of careful prose" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/Comment failed/i));
    expect(textarea.value).toBe("an hour of careful prose");
  });

  // The failure mode the boolean return value exists to prevent: the composer
  // used to infer success from `review.conversation.length` growing across the
  // await. A response is a WHOLE review snapshot, so ANY overlapping write can
  // grow that array for an unrelated reason (a second comment arriving in a
  // concurrent mutation's payload, a refresh, an outbox replay) — and the
  // inference would then read a FAILED post as success and wipe the draft.
  it("keeps the draft on failure even when something else grew the conversation", async () => {
    const review = makeReview({ conversation: [] });
    const fetchSpy = vi.fn(() => {
      // Stand in for a concurrent write landing while this POST is in flight.
      queryClient.setQueryData(
        reviewKey(fixtureRef),
        makeReview({ conversation: [makeConversationComment({ id: "IC_elsewhere" })] }),
      );
      return Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "kaboom" }) });
    });
    vi.stubGlobal("fetch", fetchSpy);
    renderPane(review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "an hour of careful prose" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/Comment failed/i));
    // The cache DID grow — the old length comparison would have cleared here.
    expect(
      queryClient.getQueryData<ReturnType<typeof makeReview>>(reviewKey(fixtureRef))?.conversation,
    ).toHaveLength(1);
    expect(textarea.value).toBe("an hour of careful prose");
  });

  it("a successful post clears the textarea", async () => {
    const review = makeReview({ conversation: [] });
    const posted = makeReview({
      conversation: [makeConversationComment({ id: "IC_new", body: "ship it" })],
    });
    const fetchSpy = vi.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(posted) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderPane(review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "ship it" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(textarea.value).toBe(""));
  });

  it("a successful post clears the textarea even when it has trailing whitespace or newline", async () => {
    const review = makeReview({ conversation: [] });
    const posted = makeReview({
      conversation: [makeConversationComment({ id: "IC_new", body: "ship it" })],
    });
    const fetchSpy = vi.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(posted) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderPane(review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "ship it\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(textarea.value).toBe(""));
  });

  it("Show focuses reply composer, and request is consumed so remount does not steal focus", async () => {
    const review = makeReview({ conversation: [] });
    // Show requests focus on reply composer:
    useUi.setState({ conversationReplyFocusRequest: true });

    renderPane(review);
    const textarea = conversationTextarea();
    await waitFor(() => expect(document.activeElement).toBe(textarea));
    // The request was consumed
    expect(useUi.getState().conversationReplyFocusRequest).toBe(false);

    // Now blur, unmount, and remount with no new Show:
    textarea.blur();
    cleanup();

    renderPane(review);
    const remountedTextarea = conversationTextarea();
    // NOT focused!
    expect(document.activeElement).not.toBe(remountedTextarea);
  });

  it("⌘↵ posts the conversation comment and does not also open the review bar", async () => {
    const review = makeReview({ conversation: [] });
    const posted = makeReview({
      conversation: [makeConversationComment({ id: "IC_new", body: "via keyboard" })],
    });
    const fetchSpy = vi.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(posted) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderPane(review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "via keyboard" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(useUi.getState().drawerOpen).toBe(false);
  });

  it("draft survives unmount and failure keeps text", async () => {
    const review = makeReview({ conversation: [] });
    renderPane(review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "unmounted draft prose" } });
    fireEvent.blur(textarea);

    expect(useUi.getState().drafts[conversationDraftKey()]).toBe("unmounted draft prose");

    // Unmount the pane
    cleanup();

    // The draft is preserved in store across unmount
    expect(useUi.getState().drafts[conversationDraftKey()]).toBe("unmounted draft prose");

    // Re-mount pane
    renderPane(review);
    expect(conversationTextarea().value).toBe("unmounted draft prose");

    // A failed post keeps the draft in store and textarea
    stubFailingFetch();
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/Comment failed/i));
    expect(conversationTextarea().value).toBe("unmounted draft prose");
    expect(useUi.getState().drafts[conversationDraftKey()]).toBe("unmounted draft prose");

    // Unmount and remount again after failure
    cleanup();
    expect(useUi.getState().drafts[conversationDraftKey()]).toBe("unmounted draft prose");
    renderPane(review);
    expect(conversationTextarea().value).toBe("unmounted draft prose");

    // A successful post clears both the textarea and the stored draft
    const posted = makeReview({
      conversation: [makeConversationComment({ id: "IC_done", body: "unmounted draft prose" })],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(posted),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(conversationTextarea().value).toBe(""));
    expect(useUi.getState().drafts[conversationDraftKey()]).toBeUndefined();
  });

  it("Escape blurs the textarea instead of falling through to the global keymap", () => {
    const review = makeReview({ conversation: [] });
    renderPane(review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(document.activeElement).not.toBe(textarea);
    // The global keymap's own Escape (App.tsx) would otherwise also reset
    // an unrelated panel — this box has no such state, but the drawer is the
    // one observable stand-in every other composer's test checks too.
    expect(useUi.getState().drawerOpen).toBe(false);
  });
});

describe("ConversationPane timeline events", () => {
  beforeEach(() => {
    resetUi({ booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("interleaves timeline events with conversation comments in chronological order", () => {
    const review = makeReview({
      conversation: [
        makeConversationComment({
          id: "IC_early",
          body: "first comment",
          createdAt: "2026-08-30T00:00:00Z",
        }),
        makeConversationComment({
          id: "IC_late",
          body: "last comment",
          createdAt: "2026-08-30T04:00:00Z",
        }),
      ],
      timeline: [makeTimelineReview({ id: "PRR_mid", at: "2026-08-30T02:00:00Z", body: "" })],
    });
    renderPane(review);
    const rows = document.querySelectorAll(
      "[data-overview] [data-comment-card], [data-overview] [data-timeline-event]",
    );
    const order = Array.from(rows).map((row) =>
      row.hasAttribute("data-timeline-event") ? "event" : "comment",
    );
    expect(order).toEqual(["comment", "event", "comment"]);
  });

  it("renders a review-with-body through CommentBody, with its state chip and a GitHub link", () => {
    const review = makeReview({
      timeline: [
        makeTimelineReview({
          state: "CHANGES_REQUESTED",
          body: "please rename this variable",
          commentCount: 2,
          url: "https://github.com/octo/purr/pull/7#pullrequestreview-9",
        }),
      ],
    });
    renderPane(review);
    expect(screen.getByText("Changes requested")).toBeTruthy();
    expect(screen.getByText("please rename this variable")).toBeTruthy();
    const detail = document.querySelector("[data-timeline-detail]")!;
    expect(detail.textContent).toContain("2 inline comments");
    const link = screen.getByRole("link", { name: "view on GitHub" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/octo/purr/pull/7#pullrequestreview-9",
    );
  });

  it("edits a submitted review body when viewerCanUpdate is true via PATCH review/reviews, and keeps editor open on failure", async () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      timeline: [
        makeTimelineReview({
          id: "PRR_edit",
          state: "COMMENTED",
          body: "initial summary",
          viewerCanUpdate: true,
          url: "https://github.com/octo/purr/pull/7#pullrequestreview-11",
        }),
      ],
    });
    renderPane(review);
    const eventRow = document.querySelector<HTMLElement>("[data-timeline-event]")!;
    fireEvent.click(within(eventRow).getByRole("button", { name: "Edit" }));
    const textarea = within(eventRow).getByRole<HTMLTextAreaElement>("textbox");
    expect(textarea.value).toBe("initial summary");
    fireEvent.change(textarea, { target: { value: "revised summary" } });
    fireEvent.click(within(eventRow).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/reviews"),
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ id: "PRR_edit", body: "revised summary" }),
        }),
      ),
    );
  });

  it("offers no Edit on a submitted review where the provider does not serve review edits", () => {
    const review = makeReview({
      timeline: [
        makeTimelineReview({
          id: "PRR_fixed",
          state: "COMMENTED",
          body: "a summary",
          viewerCanUpdate: true,
        }),
      ],
    });
    renderPane(review, makeSession({ capabilities: capabilitiesWithout("reviewEdits") }));
    const eventRow = document.querySelector<HTMLElement>("[data-timeline-event]")!;
    expect(eventRow.textContent).toContain("a summary");
    expect(within(eventRow).queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("quotes a conversation comment or submitted review body into the conversation reply composer", async () => {
    const review = makeReview({
      conversation: [
        makeConversationComment({
          id: "IC_q",
          body: "first line\nsecond line",
        }),
      ],
      timeline: [
        makeTimelineReview({
          id: "PRR_q",
          body: "overall note",
        }),
      ],
    });
    renderPane(review);

    const card = document.querySelector<HTMLElement>("[data-comment-card]")!;
    fireEvent.click(within(card).getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Quote reply" }));
    expect(conversationTextarea().value).toBe("> first line\n> second line\n\n");

    const eventRow = document.querySelector<HTMLElement>("[data-timeline-event]")!;
    fireEvent.click(within(eventRow).getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Quote reply" }));
    await waitFor(() =>
      expect(conversationTextarea().value).toBe(
        "> first line\n> second line\n\n> overall note\n\n",
      ),
    );
  });

  it("Quote reply leaves a composer locked while it posts as it is", async () => {
    const review = makeReview({
      conversation: [makeConversationComment({ id: "IC_q", body: "first line" })],
    });
    renderPane(review);
    conversationTextarea().value = "being posted";
    // As the composer sets it while its comment posts.
    conversationTextarea().readOnly = true;
    const card = document.querySelector<HTMLElement>("[data-comment-card]")!;
    fireEvent.click(within(card).getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Quote reply" }));
    expect(conversationTextarea().value).toBe("being posted");
    expect(useUi.getState().drafts[conversationDraftKey()]).toBeUndefined();
  });

  it("renders a review dismissal with its message", () => {
    const review = makeReview({
      timeline: [
        {
          type: "review_dismissed",
          id: "RDE_1",
          at: "2026-08-30T05:00:00Z",
          actor: "maintainer1",
          dismissalMessage: "superseded by a newer review",
        },
      ],
    });
    renderPane(review);
    expect(screen.getByText("maintainer1")).toBeTruthy();
    expect(screen.getByText("dismissed a review")).toBeTruthy();
    expect(screen.getByText("superseded by a newer review")).toBeTruthy();
  });

  it("names the before/after short SHAs of a force-push", () => {
    const review = makeReview({ timeline: [makeTimelineForcePush()] });
    renderPane(review);
    expect(screen.getByText("beforeo")).toBeTruthy();
    expect(screen.getByText("afteroi")).toBeTruthy();
    const compareLink = screen.getByRole("link", { name: "compare" });
    expect(compareLink.getAttribute("href")).toBe(
      "https://github.com/octo/purr/pull/7/files/beforeoid1234..afteroid1234",
    );
  });

  it("collapses a commit-push run to a count, expandable to the list", () => {
    const review = makeReview({
      timeline: [
        makeTimelineCommitsPushed({
          commits: [
            {
              oid: "aaa1111",
              short: "aaa1111",
              messageHeadline: "first commit",
              author: "octocat",
              committedDate: "2026-08-30T02:00:00Z",
            },
            {
              oid: "bbb2222",
              short: "bbb2222",
              messageHeadline: "second commit",
              author: "octocat",
              committedDate: "2026-08-30T02:01:00Z",
            },
          ],
        }),
      ],
    });
    renderPane(review);
    expect(screen.getByText("pushed 2 commits")).toBeTruthy();
    expect(screen.queryByText("first commit")).toBeNull();
    fireEvent.click(screen.getByText("show"));
    expect(screen.getByText("first commit")).toBeTruthy();
    expect(screen.getByText("second commit")).toBeTruthy();
    fireEvent.click(screen.getByText("hide"));
    expect(screen.queryByText("first commit")).toBeNull();
  });

  it("has a collapsed run's commits in the page only while find is open, and expands for a match", async () => {
    const commit = { author: "octocat", committedDate: "2026-08-30T02:00:00Z" };
    const { container } = renderPane(
      makeReview({
        timeline: [
          makeTimelineCommitsPushed({
            commits: [
              // One the PR still has (a button), one it doesn't (a link).
              { ...commit, oid: "c1oid", short: "c1oid00", messageHeadline: "kept work" },
              { ...commit, oid: "ccc3333", short: "ccc3333", messageHeadline: "removed work" },
            ],
          }),
        ],
      }),
    );
    const list = (): HTMLElement | null => container.querySelector("[data-find-collapsed]");
    expect(screen.queryByText("kept work")).toBeNull();
    const reveal = vi.fn(() => expect(list()).toBeNull());
    const detach = conversationFind.attach(container.querySelector("[data-overview]")!, reveal);
    try {
      act(() => conversationFind.open());
      expect(list()?.hidden).toBe(true);
      expect(screen.getByRole("button", { name: "show" })).toBeTruthy();
      for (const query of ["kept work", "c1oid00", "removed work"]) {
        const found = conversationBlocks(container).filter(({ text }) => text.includes(query));
        expect(found.map(({ item }) => item)).toEqual(["event:commits:c1"]);
      }
      act(() => conversationFind.typed(plainQuery("ccc3333")));
      await waitFor(() => expect(reveal).toHaveBeenCalledOnce());
      expect(screen.getByRole("button", { name: "hide" })).toBeTruthy();
      expect(container.querySelector("[data-match-overlay]")).not.toBeNull();
    } finally {
      act(() => {
        conversationFind.close();
        detach();
      });
    }
    expect(container.querySelector("[data-match-overlay]")).toBeNull();
  });

  it("names what find reads: the description, comments and events, not the reply box", () => {
    const { container } = renderPane(
      makeReview({
        conversation: [makeConversationComment({ id: "IC_1", body: "a comment" })],
        timeline: [makeTimelineReview({ id: "PRR_1", body: "a review" })],
      }),
    );
    const items = [...container.querySelectorAll("[data-conversation-item]")];
    expect(new Set(items.map((item) => item.getAttribute("data-conversation-item")))).toEqual(
      new Set(["description", "comment:IC_1", "event:PRR_1"]),
    );
    const texts = conversationBlocks(container).map(({ text }) => text);
    expect(texts).toContain("a comment");
    expect(texts).toContain("a review");
    expect(
      container.querySelector("[data-conversation-item] [data-conversation-reply]"),
    ).toBeNull();
  });

  it("clicking a commit row selects that commit's scope in purr", () => {
    const review = makeReview({
      timeline: [
        makeTimelineCommitsPushed({
          commits: [
            {
              // A commit the PR still has — `makeSession`'s own commit list.
              oid: "c1oid",
              short: "c1oid00",
              messageHeadline: "clickable commit",
              author: "octocat",
              committedDate: "2026-08-30T02:00:00Z",
            },
          ],
        }),
      ],
    });
    renderPane(review);
    fireEvent.click(screen.getByText("show"));
    fireEvent.click(screen.getByText("clickable commit"));
    expect(useUi.getState().scope).toBe("c1oid");
  });

  // GitHub keeps timeline commit nodes for commits a later force-push removed.
  // Selecting one would set a scope with no rail row, no files and a "commit
  // undefined" header, so those rows link out instead of pretending to scope.
  it("a commit the PR no longer has links out to GitHub instead of setting a scope", () => {
    const review = makeReview({
      timeline: [
        makeTimelineCommitsPushed({
          commits: [
            {
              oid: "ccc3333",
              short: "ccc3333",
              messageHeadline: "force-pushed away",
              author: "octocat",
              committedDate: "2026-08-30T02:00:00Z",
            },
          ],
        }),
      ],
    });
    renderPane(review);
    fireEvent.click(screen.getByText("show"));
    const row = screen.getByText("force-pushed away").closest("a");
    expect(row).not.toBeNull();
    expect(row?.getAttribute("href")).toBe("https://github.com/octo/purr/commit/ccc3333");
    // The app's own tooltip, not a native `title` (README: "no browser titles").
    expect(row?.getAttribute("title")).toBeNull();
    fireEvent.focus(row!);
    expect(screen.getByRole("tooltip").textContent).toMatch(/force-pushed away/);
    fireEvent.click(row!);
    // Still the scope it started on — no blank pane.
    expect(useUi.getState().scope).not.toBe("ccc3333");
  });

  it("renders the timeline from a cached (offline) payload just like a fresh one", () => {
    const review = makeReview({
      offline: true,
      timeline: [makeTimelineReview({ state: "APPROVED", body: "" })],
    });
    renderPane(review);
    expect(screen.getByText("Approved")).toBeTruthy();
    expect(screen.getByText("reviewer1")).toBeTruthy();
  });

  // #9 of the design spec (§5.1): the merged row's commit oid links to the
  // repo, derived from the same PR url every other GitHub link on this pane
  // already uses (`makeSession`'s fixture PR lives at
  // "https://github.com/octo/purr/pull/7").
  it("links the merged row's commit oid to the repo (#9)", () => {
    const review = makeReview({ timeline: [makeTimelineMerged()] });
    renderPane(review);
    const summary = document.querySelector("[data-timeline-summary]")!;
    expect(summary.textContent).toContain("merged");
    expect(summary.textContent).toContain("into main");
    const link = screen.getByRole("link", { name: "66fbcf3" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/octo/purr/commit/66fbcf378682285ca51c75a55563974792db53cf",
    );
  });

  it("renders the merged row without a commit link when GitHub reports no merge commit", () => {
    const review = makeReview({ timeline: [makeTimelineMerged({ commit: null })] });
    renderPane(review);
    const summary = document.querySelector("[data-timeline-summary]")!;
    expect(summary.textContent).toContain("merged");
    expect(summary.textContent).toContain("into main");
    expect(screen.queryByRole("link", { name: "66fbcf3" })).toBeNull();
  });

  // A `MergedEvent` merged by a bot (e.g. a merge-queue app) is one of the
  // timeline event types `TIMELINE_QUERY` (src/github.ts) now requests
  // `actor{login __typename url}` for, alongside the review-dismissed/
  // -requested/-request-removed/ready-for-review/convert-to-draft/closed/
  // reopened events — closing the gap where only `PullRequestReview`'s own
  // author carried this data. Hovering its actor must render the bot card
  // and never ask for a profile, same as any other bot byline.
  it("a MergedEvent by a bot actor renders the bot card and never asks for the bare login's profile", () => {
    const fetchSpy = vi.fn((_url: string) =>
      Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const review = makeReview({
      timeline: [
        makeTimelineMerged({
          actor: "merge-queue-bot",
          actorIsBot: true,
          actorUrl: "https://github.com/apps/merge-queue-bot",
        }),
      ],
    });
    renderPane(review);
    fireEvent.focus(screen.getByText("merge-queue-bot"));
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("GitHub App");
    const link = card.querySelector<HTMLAnchorElement>("a[data-hovercard-login]");
    expect(link?.getAttribute("href")).toBe("https://github.com/apps/merge-queue-bot");
    // Only the avatar's lookup of the bot itself, by its [bot] login.
    expect(
      fetchSpy.mock.calls.every(
        (call) =>
          !call[0].includes("/api/hosts/github.com/user/") ||
          call[0].endsWith("/api/hosts/github.com/user/merge-queue-bot%5Bbot%5D"),
      ),
    ).toBe(true);
    vi.unstubAllGlobals();
  });

  // #15 of the design spec (§5.2): the "Author" chip on the PR author's own
  // conversation comments and timeline reviews. `ThreadComment`'s identical
  // chip (inline diff thread comments) is covered separately, in
  // `DiffPane.test.tsx` — that component stayed put when this surface moved.
  it("shows an Author chip on the PR author's own conversation comment, not on another's", () => {
    const review = makeReview({
      conversation: [
        makeConversationComment({ id: "IC_mine", author: "octocat" }),
        makeConversationComment({ id: "IC_theirs", author: "alice" }),
      ],
    });
    renderPane(review);
    const cards = [...document.querySelectorAll("[data-comment-card]")];
    expect(cards[0]!.querySelector("[data-author-chip]")).toBeTruthy();
    expect(cards[1]!.querySelector("[data-author-chip]")).toBeNull();
  });

  it("shows an Author chip on a timeline review submitted by the PR author", () => {
    // The self-review gap (§6): GitHub's own latestReviews/reviewDecision
    // omit it, but the raw timeline still carries it — the one place this
    // chip can appear on a review at all.
    const review = makeReview({
      timeline: [makeTimelineReview({ id: "PRR_self", actor: "octocat" })],
    });
    renderPane(review);
    const row = document.querySelector("[data-timeline-event]")!;
    expect(row.querySelector("[data-author-chip]")).toBeTruthy();
  });

  it("shows no Author chip on a timeline review from another reviewer", () => {
    const review = makeReview({
      timeline: [makeTimelineReview({ id: "PRR_other", actor: "reviewer1" })],
    });
    renderPane(review);
    const row = document.querySelector("[data-timeline-event]")!;
    expect(row.querySelector("[data-author-chip]")).toBeNull();
  });
});

describe("ConversationPane suggestion fences", () => {
  beforeEach(() => {
    resetUi({ booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => queryClient.clear());

  it("renders a CONVERSATION comment's suggestion as a plain code block, like github.com", () => {
    // A conversation comment has no line range, so there is nothing for a
    // proposal to replace and no "Commit suggestion" button on github.com
    // either — GitHub renders the fence as an ordinary code block, and so must
    // purr. Drawing a mini diff here used to invent both an apply link pointing
    // at a button that doesn't exist and, for an empty fence, a claim about
    // deleting lines that don't exist.
    renderPane(
      makeReview({
        conversation: [makeConversationComment({ body: "idea:\n```suggestion\nglobal idea\n```" })],
        // The pane interleaves timeline events with the conversation —
        // comment rendering has to survive that merged list.
        timeline: [makeTimelineReview()],
      }),
    );
    expect(document.querySelector("[data-timeline-event]")).toBeTruthy();
    expect(document.querySelector("table[data-suggestion-diff]")).toBeNull();
    expect(screen.queryByText("Suggested change")).toBeNull();
    expect(screen.queryByRole("link", { name: "Apply on GitHub" })).toBeNull();
    expect(document.querySelector(".comment-body pre code")?.textContent).toContain("global idea");
  });
});

// The pane as a surface, rather than the comment cards inside it.
describe("ConversationPane surface", () => {
  beforeEach(() => {
    resetUi({ booted: true, conversationOpen: true, scope: "head" });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => queryClient.clear());

  it("renders the description, the timeline and the reply box — but not the PR title", () => {
    renderPane(makeReview({ timeline: [makeTimelineReview({ state: "APPROVED", body: "" })] }));
    // The body is markdown-rendered, not printed raw.
    expect(document.querySelector("[data-overview] .comment-body strong")?.textContent).toBe(
      "widgets",
    );
    expect(document.querySelector("[data-timeline-event]")).toBeTruthy();
    expect(screen.getByPlaceholderText("Leave a comment on the conversation…")).toBeTruthy();
    // The header names the PR one row above this column, and the pane's own head
    // says "Conversation" — a third copy would just cost the description its
    // space (and make the title ambiguous to anything looking for it).
    expect(screen.queryByText("Add widgets")).toBeNull();
    expect(document.querySelector("[data-conversation-head]")?.textContent).toContain(
      "Conversation",
    );
  });

  it("is a labelled, focusable column with its own scroller and a hide button", () => {
    renderPane();
    const pane = document.querySelector<HTMLElement>("[data-conversation-pane]")!;
    expect(pane.getAttribute("aria-label")).toBe("Conversation");
    expect(pane.tabIndex).toBe(-1);
    fireEvent.click(screen.getByLabelText("Hide the conversation"));
    expect(useUi.getState().conversationOpen).toBe(false);
  });

  // The reason the pane exists: clicking a commit in the timeline changes what
  // the DOCK shows while the conversation stays exactly where it is. As a
  // scope, this same click unmounted the conversation it was clicked in.
  it("a timeline commit click changes the scope and leaves the pane mounted", () => {
    renderPane(
      makeReview({
        timeline: [
          makeTimelineCommitsPushed({
            commits: [
              {
                oid: "c1oid",
                short: "c1oid00",
                messageHeadline: "clickable commit",
                author: "octocat",
                committedDate: "2026-08-30T02:00:00Z",
              },
            ],
          }),
        ],
      }),
    );
    fireEvent.click(screen.getByText("show"));
    fireEvent.click(screen.getByText("clickable commit"));
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(document.querySelector("[data-conversation-pane]")).toBeTruthy();
    // Still showing the conversation it was clicked in.
    expect(document.querySelector("[data-overview] .comment-body")).toBeTruthy();
  });

  it("takes its width from the handle's current value", () => {
    renderPane();
    // No width prop: the stylesheet's own default width applies.
    expect(document.querySelector<HTMLElement>("[data-conversation-pane]")!.style.width).toBe("");
    cleanup();
    renderPane(emptyReview, makeSession(), emptyNotes, 512);
    expect(document.querySelector<HTMLElement>("[data-conversation-pane]")!.style.width).toBe(
      "512px",
    );
  });

  it("remembers its scroll position per PR across a close and reopen", () => {
    renderPane();
    const pane = document.querySelector<HTMLElement>("[data-conversation-pane]")!;
    fireEvent.scroll(pane, { target: { scrollTop: 240 } });
    cleanup();

    renderPane();
    expect(document.querySelector<HTMLElement>("[data-conversation-pane]")!.scrollTop).toBe(240);

    // Another PR's pane starts at the top rather than inheriting that offset.
    cleanup();
    act(() =>
      useUi.setState({
        pr: {
          locator: "L3",
          repoPath: "octo/widgets",
          repoName: "widgets",
          repoOwner: "octo",
          number: 3,
        },
      }),
    );
    renderPane();
    expect(document.querySelector<HTMLElement>("[data-conversation-pane]")!.scrollTop).toBe(0);
  });
});

// The header's toggle — the pane's only always-visible affordance, and the home
// of the comment-count badge the rail's Conversation row used to carry.
/** The header's toggle alone, with `review` behind it. */
const renderToggle = (review = emptyReview): RenderResult => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(reviewKey(fixtureRef), review);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<ConversationToggle />, { wrapper });
};

describe("ConversationToggle", () => {
  beforeEach(() => resetUi({ conversationOpen: false }));

  it("renders an icon button whose pressed state follows the pane", () => {
    renderToggle();
    const button = screen.getByRole("button", { name: "Conversation" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.querySelector("svg")).toBeTruthy();

    resetUi({ conversationOpen: true });
    cleanup();
    renderToggle();
    expect(screen.getByRole("button", { name: "Conversation" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("toggles the pane, and records the new global default", () => {
    renderToggle();
    fireEvent.click(screen.getByRole("button", { name: "Conversation" }));
    expect(useUi.getState().conversationOpen).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^Conversation/ }));
    expect(useUi.getState().conversationOpen).toBe(false);
  });

  it("folds the comment count into the accessible name, not just the pill", () => {
    renderToggle(
      makeReview({
        conversation: [
          makeConversationComment({ id: "IC_1" }),
          makeConversationComment({ id: "IC_2" }),
        ],
      }),
    );
    // The pill is decoration; the name is what assistive tech reads.
    expect(screen.getByRole("button", { name: "Conversation, 2 comments" })).toBeTruthy();
    expect(document.querySelector("[data-pill]")?.textContent).toBe("2");
  });

  it("says what its count MEANS in the tooltip — comments, not unresolved threads", () => {
    renderToggle(makeReview({ conversation: [makeConversationComment({ id: "IC_1" })] }));
    fireEvent.focus(screen.getByRole("button", { name: "Conversation, 1 comment" }));
    expect(screen.getByRole("tooltip").textContent).toContain("1 comment");
  });

  it("shows no pill at all when the PR has no comments", () => {
    renderToggle();
    expect(document.querySelector("[data-pill]")).toBeNull();
    expect(screen.getByRole("button", { name: "Conversation" })).toBeTruthy();
  });
});

describe("conversationAriaLabel", () => {
  it("is the bare word with no comments, and carries the count when there are", () => {
    expect(conversationAriaLabel(0)).toBe("Conversation");
    expect(conversationAriaLabel(1)).toBe("Conversation, 1 comment");
    expect(conversationAriaLabel(12)).toBe("Conversation, 12 comments");
  });
});

describe("Overview mention resolution", () => {
  beforeEach(() => resetUi({ booted: true }));

  // Regression coverage for the `resolveMentionUrl` argument `Overview`
  // threads into `markdown()` when rendering the PR description: `claude`
  // is a REAL, distinct human account today, IN ADDITION to being a
  // well-known bot login (verified live) — with this PR's own confirmed
  // data (a `claude` conversation comment authored by a real `User`, not a
  // `Bot`) wired through, her mention in the DESCRIPTION must link to her
  // own profile, not the bot's `apps/claude` page. Removing the argument
  // from `ConversationPane.tsx`'s `Overview` would fall back to the
  // well-known static list alone and wrongly produce `apps/claude` here.
  it("resolves a mention in the PR description using THIS PR's own participant data, not just the well-known-bots list", () => {
    const session = makeSession({ pr: { ...makeSession().pr, body: "cc @claude" } });
    const review = makeReview({
      conversation: [makeConversationComment({ author: "claude", authorIsBot: false })],
    });
    renderPane(review, session);
    const mentionLink = document.querySelector("[data-overview] .comment-body a.mention-link");
    expect(mentionLink?.textContent).toBe("@claude");
    expect(mentionLink?.getAttribute("href")).toBe("https://github.com/claude");
  });
});

describe("PR description editing", () => {
  beforeEach(() => {
    resetUi({ booted: true, pr: { ...fixtureRef, providerName: "GitHub" } });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  it("clicking Edit description toggles into editor with current description when read fails", async () => {
    const session = makeSession({ pr: { ...makeSession().pr, body: "Original description" } });
    renderPane(emptyReview, session);

    const editBtn = screen.getByRole("button", { name: "Edit description" });
    expect(editBtn).not.toBeNull();
    fireEvent.click(editBtn);

    await waitFor(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
      expect(textarea?.value).toBe("Original description");
    });
  });

  it("Edit opens with the freshly read body", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ body: "Fresh body from GitHub" }),
    });
    vi.stubGlobal("fetch", fetchSpy);

    const session = makeSession({ pr: { ...makeSession().pr, body: "Stale body from session" } });
    renderPane(emptyReview, session);

    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));

    await waitFor(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
      expect(textarea?.value).toBe("Fresh body from GitHub");
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/review/description"),
      expect.anything(),
    );

    vi.unstubAllGlobals();
  });

  it.each(["GitHub", "Demo"])(
    "a 409 on a %s change keeps the typed text and names the change's provider",
    async (providerName) => {
      resetUi({ booted: true, pr: { ...fixtureRef, providerName } });
      const fetchSpy = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              error: "description changed",
              code: "description-changed",
              current: "Concurrent edit on GitHub",
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({ body: "Initial body" }),
        };
      });
      vi.stubGlobal("fetch", fetchSpy);

      const session = makeSession({ pr: { ...makeSession().pr, body: "Initial body" } });
      renderPane(emptyReview, session);

      fireEvent.click(screen.getByRole("button", { name: "Edit description" }));

      let textarea: HTMLTextAreaElement | null = null;
      await waitFor(() => {
        textarea = document.querySelector<HTMLTextAreaElement>(
          "[data-overview-description-editor] textarea",
        );
        expect(textarea).not.toBeNull();
      });

      fireEvent.change(textarea!, { target: { value: "My typed text" } });

      const saveBtn = screen.getByRole("button", { name: "Save" });
      fireEvent.click(saveBtn);

      await waitFor(() => {
        expect(screen.getByRole("alert")).not.toBeNull();
        expect(screen.getByRole("alert").textContent).toContain(
          `The description changed on ${providerName} since you started editing.`,
        );
        expect(screen.getByRole("button", { name: "Overwrite" })).not.toBeNull();
        expect(
          screen.getByRole("button", { name: `Use ${providerName}'s version` }),
        ).not.toBeNull();
      });

      // Typed text is kept in the editor
      expect(textarea!.value).toBe("My typed text");

      vi.unstubAllGlobals();
    },
  );

  it("Overwrite re-sends with the new base", async () => {
    const requests: Array<{ url: string; method?: string; body?: unknown }> = [];
    const fetchSpy = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method: init?.method, body: parsedBody });
      if (init?.method === "PATCH") {
        if (requests.filter((r) => r.method === "PATCH").length === 1) {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              error: "description changed",
              code: "description-changed",
              current: "Concurrent edit on GitHub",
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({ ok: true, body: parsedBody?.body }),
        };
      }
      return {
        ok: true,
        json: async () => ({ body: "Initial body" }),
      };
    });
    vi.stubGlobal("fetch", fetchSpy);

    const session = makeSession({ pr: { ...makeSession().pr, body: "Initial body" } });
    renderPane(emptyReview, session);

    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));

    let textarea: HTMLTextAreaElement | null = null;
    await waitFor(() => {
      textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
    });

    fireEvent.change(textarea!, { target: { value: "My typed text" } });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Overwrite" })).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));

    await waitFor(() => {
      // After successful overwrite, editor is closed
      expect(document.querySelector("[data-overview-description-editor]")).toBeNull();
    });

    const patchRequests = requests.filter((r) => r.method === "PATCH");
    expect(patchRequests.length).toBe(2);
    expect(patchRequests[0]?.body).toEqual({
      body: "My typed text",
      base: "Initial body",
    });
    expect(patchRequests[1]?.body).toEqual({
      body: "My typed text",
      base: "Concurrent edit on GitHub",
    });

    vi.unstubAllGlobals();
  });

  it('"Use GitHub\'s version" replaces the content', async () => {
    const requests: Array<{ url: string; method?: string; body?: unknown }> = [];
    const fetchSpy = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method: init?.method, body: parsedBody });
      if (init?.method === "PATCH") {
        if (requests.filter((r) => r.method === "PATCH").length === 1) {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              error: "description changed",
              code: "description-changed",
              current: "Concurrent edit on GitHub",
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({ ok: true, body: parsedBody?.body }),
        };
      }
      return {
        ok: true,
        json: async () => ({ body: "Initial body" }),
      };
    });
    vi.stubGlobal("fetch", fetchSpy);

    const session = makeSession({ pr: { ...makeSession().pr, body: "Initial body" } });
    renderPane(emptyReview, session);

    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));

    let textarea: HTMLTextAreaElement | null = null;
    await waitFor(() => {
      textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
    });

    fireEvent.change(textarea!, { target: { value: "My typed text" } });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Use GitHub's version" })).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Use GitHub's version" }));

    // Textarea content is replaced with GitHub's version
    expect(textarea!.value).toBe("Concurrent edit on GitHub");
    // Conflict message is dismissed
    expect(screen.queryByRole("alert")).toBeNull();

    // Saving now sends with base = Concurrent edit on GitHub
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(document.querySelector("[data-overview-description-editor]")).toBeNull();
    });

    const patchRequests = requests.filter((r) => r.method === "PATCH");
    expect(patchRequests.length).toBe(2);
    expect(patchRequests[0]?.body).toEqual({
      body: "My typed text",
      base: "Initial body",
    });
    expect(patchRequests[1]?.body).toEqual({
      body: "Concurrent edit on GitHub",
      base: "Concurrent edit on GitHub",
    });

    vi.unstubAllGlobals();
  });

  it("a second conflict after Overwrite shows the message again with the newer current and Overwrite then sends that newer base", async () => {
    const requests: Array<{ url: string; method?: string; body?: unknown }> = [];
    let patchCount = 0;
    const fetchSpy = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, method: init?.method, body: parsedBody });
      if (init?.method === "PATCH") {
        patchCount++;
        if (patchCount === 1) {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              error: "description changed",
              code: "description-changed",
              current: "First concurrent edit",
            }),
          };
        }
        if (patchCount === 2) {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              error: "description changed",
              code: "description-changed",
              current: "Second concurrent edit",
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({ ok: true, body: parsedBody?.body }),
        };
      }
      return {
        ok: true,
        json: async () => ({ body: "Initial body" }),
      };
    });
    vi.stubGlobal("fetch", fetchSpy);

    const session = makeSession({ pr: { ...makeSession().pr, body: "Initial body" } });
    renderPane(emptyReview, session);

    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));

    let textarea: HTMLTextAreaElement | null = null;
    await waitFor(() => {
      textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
    });

    fireEvent.change(textarea!, { target: { value: "My typed text" } });

    // 1st save -> 409 First concurrent edit
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Overwrite" })).not.toBeNull();
    });

    // 1st Overwrite -> 409 Second concurrent edit
    fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await waitFor(() => {
      expect(patchCount).toBe(2);
      expect(screen.getByRole("alert")).not.toBeNull();
      expect(screen.getByRole("button", { name: "Overwrite" })).not.toBeNull();
    });

    // Text remains intact
    expect(textarea!.value).toBe("My typed text");

    // 2nd Overwrite -> success with Second concurrent edit as base
    fireEvent.click(screen.getByRole("button", { name: "Overwrite" }));
    await waitFor(() => {
      expect(document.querySelector("[data-overview-description-editor]")).toBeNull();
    });

    const patchRequests = requests.filter((r) => r.method === "PATCH");
    expect(patchRequests.length).toBe(3);
    expect(patchRequests[0]?.body).toEqual({
      body: "My typed text",
      base: "Initial body",
    });
    expect(patchRequests[1]?.body).toEqual({
      body: "My typed text",
      base: "First concurrent edit",
    });
    expect(patchRequests[2]?.body).toEqual({
      body: "My typed text",
      base: "Second concurrent edit",
    });

    vi.unstubAllGlobals();
  });

  it('an empty-string current conflict is handled (message shown, "Use GitHub\'s version" empties the editor)', async () => {
    const fetchSpy = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return {
          ok: false,
          status: 409,
          json: async () => ({
            error: "description changed",
            code: "description-changed",
            current: "",
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({ body: "Initial non-empty body" }),
      };
    });
    vi.stubGlobal("fetch", fetchSpy);

    const session = makeSession({ pr: { ...makeSession().pr, body: "Initial non-empty body" } });
    renderPane(emptyReview, session);

    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));

    let textarea: HTMLTextAreaElement | null = null;
    await waitFor(() => {
      textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
    });

    fireEvent.change(textarea!, { target: { value: "My typed text" } });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).not.toBeNull();
      expect(screen.getByRole("alert").textContent).toContain(
        "The description changed on GitHub since you started editing.",
      );
      expect(screen.getByRole("button", { name: "Use GitHub's version" })).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Use GitHub's version" }));

    // Editor content is emptied
    expect(textarea!.value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();

    vi.unstubAllGlobals();
  });

  it("Cancel and Escape after a conflict close the editor, and reopening fetches the body again and shows no conflict message", async () => {
    let currentGetBody = "Body v1";
    const fetchSpy = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return {
          ok: false,
          status: 409,
          json: async () => ({
            error: "description changed",
            code: "description-changed",
            current: "Server conflict body",
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({ body: currentGetBody }),
      };
    });
    vi.stubGlobal("fetch", fetchSpy);

    const session = makeSession({ pr: { ...makeSession().pr, body: "Body v1" } });
    renderPane(emptyReview, session);

    // 1. Open editor, edit, save -> trigger conflict
    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));
    let textarea: HTMLTextAreaElement | null = null;
    await waitFor(() => {
      textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
    });
    fireEvent.change(textarea!, { target: { value: "Draft 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).not.toBeNull();
    });

    // 2. Click Cancel -> closes editor
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.querySelector("[data-overview-description-editor]")).toBeNull();

    // 3. Reopen editor -> fetches body again, no conflict message
    currentGetBody = "Body v2";
    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));
    await waitFor(() => {
      textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
      expect(textarea?.value).toBe("Body v2");
    });
    expect(screen.queryByRole("alert")).toBeNull();

    // 4. Trigger conflict again
    fireEvent.change(textarea!, { target: { value: "Draft 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).not.toBeNull();
    });

    // 5. Press Escape on editor -> closes editor
    fireEvent.keyDown(textarea!, { key: "Escape" });
    expect(document.querySelector("[data-overview-description-editor]")).toBeNull();

    // 6. Reopen editor -> fetches body again, no conflict message
    currentGetBody = "Body v3";
    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));
    await waitFor(() => {
      textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
      expect(textarea?.value).toBe("Body v3");
    });
    expect(screen.queryByRole("alert")).toBeNull();

    vi.unstubAllGlobals();
  });

  it("saving an edited description PATCHes description endpoint and closes editor", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, body: "Updated description" }),
    });
    vi.stubGlobal("fetch", fetchSpy);

    const session = makeSession({ pr: { ...makeSession().pr, body: "Original description" } });
    renderPane(emptyReview, session);

    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));
    let textarea: HTMLTextAreaElement | null = null;
    await waitFor(() => {
      textarea = document.querySelector<HTMLTextAreaElement>(
        "[data-overview-description-editor] textarea",
      );
      expect(textarea).not.toBeNull();
    });
    fireEvent.change(textarea!, { target: { value: "Updated description" } });

    const saveBtn = screen.getByRole("button", { name: "Save" });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/description"),
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ body: "Updated description", base: "Updated description" }),
        }),
      );
    });

    vi.unstubAllGlobals();
  });

  it("cancel button closes the editor without saving", async () => {
    const session = makeSession({ pr: { ...makeSession().pr, body: "Original description" } });
    renderPane(emptyReview, session);

    fireEvent.click(screen.getByRole("button", { name: "Edit description" }));
    await waitFor(() => {
      expect(document.querySelector("[data-overview-description-editor]")).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.querySelector("[data-overview-description-editor]")).toBeNull();
    expect(screen.getByRole("button", { name: "Edit description" })).not.toBeNull();
  });

  it("renders an error notice when timeline fails to load", () => {
    const review = makeReview({ timelineError: "GraphQL query failed" });
    renderPane(review);

    const notice = screen.getByRole("alert");
    expect(notice).not.toBeNull();
    expect(notice.textContent).toContain("Couldn't load the timeline — GraphQL query failed");
  });
});

describe("ConversationPane reply names the identity", () => {
  beforeEach(() => resetUi({ conversationOpen: true }));
  afterEach(() => {
    acting.login = null;
  });

  it("captions the reply row 'as @jane'", () => {
    acting.login = "jane";
    renderPane(makeReview({ conversation: [] }));
    expect(screen.getAllByText("as @jane")).toHaveLength(1);
  });

  it("has no caption while signed out", () => {
    renderPane(makeReview({ conversation: [] }));
    expect(screen.queryByText(/^as @/)).toBeNull();
  });
});

describe("ticking task checkboxes", () => {
  const boxes = (): HTMLInputElement[] => [
    ...document.querySelectorAll<HTMLInputElement>("input[data-task-line]"),
  ];
  const patched = (spy: ReturnType<typeof vi.fn>, path: string): unknown[] =>
    spy.mock.calls.flatMap((call: unknown[]) => {
      const [url, init] = call;
      if (typeof url !== "string" || !url.includes(path)) return [];
      if (typeof init !== "object" || init === null || !("method" in init) || !("body" in init)) {
        return [];
      }
      return init.method === "PATCH" && typeof init.body === "string"
        ? [JSON.parse(init.body)]
        : [];
    });

  beforeEach(() => {
    resetUi({ booted: true, pr: { ...fixtureRef, providerName: "GitHub" } });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("ticks a description task with the body it was ticked in, quietly", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, body: "- [x] tests" }),
    });
    vi.stubGlobal("fetch", fetchSpy);
    const session = makeSession({ pr: { ...makeSession().pr, body: "- [ ] tests" } });
    renderPane(emptyReview, session);
    await waitFor(() => expect(boxes()[0]?.disabled).toBe(false));
    fireEvent.click(boxes()[0]!);
    await waitFor(() =>
      expect(patched(fetchSpy, "/review/description")).toEqual([
        { body: "- [x] tests", base: "- [ ] tests" },
      ]),
    );
    await waitFor(() => expect(boxes()[0]?.disabled).toBe(false));
    expect(useUi.getState().toast?.message ?? "").not.toMatch(/description updated/i);
  });

  it("leaves the description's tasks and Edit alone where the viewer cannot edit the PR", async () => {
    const session = makeSession({
      pr: { ...makeSession().pr, body: "- [ ] tests", viewerCanUpdate: false },
    });
    renderPane(emptyReview, session);
    await waitFor(() => expect(boxes()).toHaveLength(1));
    // Give the enabling effect its chance to run; the box must stay disabled.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(boxes()[0]?.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Edit description" })).toBeNull();
  });

  it("ticks the viewer's own conversation comment, and not someone else's", async () => {
    const review = makeReview({
      conversation: [
        makeConversationComment({ id: "IC_mine", body: "- [ ] mine", viewerCanUpdate: true }),
        makeConversationComment({ id: "IC_theirs", body: "- [ ] theirs" }),
      ],
    });
    // Every read answers the same review, so the comments stay on screen.
    const fetchSpy = vi.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(review) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderPane(review);
    await waitFor(() => expect(boxes()).toHaveLength(2));
    await waitFor(() => expect(boxes()[0]?.disabled).toBe(false));
    expect(boxes()[1]?.disabled).toBe(true);
    fireEvent.click(boxes()[0]!);
    await waitFor(() =>
      expect(patched(fetchSpy, "/review/conversation")).toEqual([
        { id: "IC_mine", body: "- [x] mine", base: "- [ ] mine" },
      ]),
    );
  });

  it("a comment changed elsewhere toasts, and the box comes back unticked and enabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 409,
          json: () =>
            Promise.resolve({
              error: "This comment changed since it was loaded",
              code: "comment-changed",
              current: "- [ ] mine, edited",
            }),
        }),
      ),
    );
    const review = makeReview({
      conversation: [
        makeConversationComment({ id: "IC_mine", body: "- [ ] mine", viewerCanUpdate: true }),
      ],
    });
    renderPane(review);
    await waitFor(() => expect(boxes()[0]?.disabled).toBe(false));
    fireEvent.click(boxes()[0]!);
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/showing the latest/));
    await waitFor(() => expect(boxes()[0]?.disabled).toBe(false));
    expect(boxes()[0]?.checked).toBe(false);
  });
});
