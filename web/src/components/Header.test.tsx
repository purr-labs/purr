import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PrGithubState, PrRefPayload } from "@purr/api-types";

import {
  emptyReview,
  fixtureRef,
  makeChecksPayload,
  makeChecksRollup,
  makeComment,
  makeNote,
  makeNotes,
  makeLifecycle,
  makeReview,
  makeReviewer,
  makeReviewState,
  makeSession,
  makeStatus,
  makeThread,
  onlineConnectivity,
  renderWithData,
  resetUi,
  unchangedStatus,
  withTruncatedElements,
} from "../test/fixtures.tsx";
import { checksKey, connectivityKey, reviewKey, sessionKey, statusKey } from "../queries.ts";
import { queryClient as appQueryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { Header } from "./Header.tsx";

/** Focus opens the shared tooltip primitive instantly (no hover-intent
 * delay), so this reads a trigger's tooltip content without needing fake
 * timers — the rich-tooltip equivalent of the old `element.title` check. */
const tooltipTextOf = (trigger: HTMLElement): string | null => {
  fireEvent.focus(trigger);
  const text = screen.getByRole("tooltip").textContent;
  fireEvent.blur(trigger);
  return text;
};

describe("Header", () => {
  beforeEach(() => resetUi());

  it("renders the PR meta, churn, and reviewed progress", () => {
    renderWithData(<Header />);
    expect(screen.getByText("#7")).toBeTruthy();
    expect(screen.getByText("Add widgets")).toBeTruthy();
    expect(screen.getByText("widgets → main")).toBeTruthy();
    expect(screen.getByText("+12")).toBeTruthy();
    expect(screen.getByText("−4")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
  });

  // The title + number ARE the GitHub affordance now — the separate
  // "open on GitHub" chip was dropped to declutter the bar.
  it("links the title + number to the PR on GitHub, in a new tab", () => {
    renderWithData(<Header />);
    const link = screen.getByRole("link", { name: /#7.*Add widgets/ });
    expect(link.getAttribute("href")).toBe("https://github.com/octo/purr/pull/7");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
    expect(screen.queryByRole("link", { name: "open on GitHub" })).toBeNull();
  });

  it("hides the pending-count pill when nothing is pending", () => {
    renderWithData(<Header />);
    const submit = screen.getByRole("button", { name: /Review/ });
    expect(submit.querySelector(".pill")).toBeNull();
  });

  it("shows the pending-count pill for unsubmitted review comments", () => {
    renderWithData(<Header />, {
      review: makeReview({
        pending: { id: "PRR_1", body: "" },
        threads: [
          makeThread({
            comments: [makeComment({ pending: true }), makeComment({ id: "PRRC_2" })],
          }),
        ],
      }),
    });
    const submit = screen.getByRole("button", { name: /Review/ });
    expect(submit.querySelector(".pill")?.textContent).toBe("1");
  });

  it("has no manual Sync button — implicit sync replaced it", () => {
    renderWithData(<Header />);
    expect(screen.queryByRole("button", { name: /sync/i })).toBeNull();
  });

  // The Switch PR button was dropped — ⌘K and the tab strip's "+" both open
  // the selector already, and topbar real estate is scarce.
  it("has no Switch PR button — ⌘K and the tab strip's + replaced it", () => {
    renderWithData(<Header />);
    expect(screen.queryByRole("button", { name: "Switch PR" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open PR" })).toBeNull();
  });

  // Pins the momentary-action convention: Refresh never carries a
  // persistent pressed/active state — the dot badge (asserted elsewhere)
  // is the only affordance for "there's something new", not a fill.
  it("the Refresh button never carries aria-pressed, even with a pending change badge", () => {
    renderWithData(<Header />, { status: makeStatus({ changed: true, headMoved: true }) });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.hasAttribute("aria-pressed")).toBe(false);
    expect(refreshButton.className).not.toContain("btn-toggle");
  });

  it("shows no refresh badge while the PR is unchanged", () => {
    renderWithData(<Header />, { status: makeStatus({ changed: false }) });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector(".refresh-dot")).toBeNull();
    expect(tooltipTextOf(refreshButton)).toBe("Re-fetch the PR (R)");
  });

  it("shows the refresh badge, with a head-move tooltip, once new commits are detected", () => {
    renderWithData(<Header />, {
      status: makeStatus({ changed: true, headMoved: true }),
    });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector(".refresh-dot")).toBeTruthy();
    expect(tooltipTextOf(refreshButton)).toBe("New commits upstream — click to refresh (R)");
  });

  it("shows the refresh badge, with a different tooltip, for a non-head-move change", () => {
    renderWithData(<Header />, {
      status: makeStatus({ changed: true, headMoved: false }),
    });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector(".refresh-dot")).toBeTruthy();
    expect(tooltipTextOf(refreshButton)).toBe("PR updated upstream — click to refresh (R)");
  });

  it("shows Refresh as pending and disabled while the rebuild is in flight", async () => {
    // A refresh rebuilds the whole session server-side — slow enough that the
    // button used to look idle throughout, inviting a second click.
    // Typed by URL so the call-log assertions below can read it.
    const spy = vi.fn<(url: string) => Promise<never>>(() => new Promise(() => {}));
    vi.stubGlobal("fetch", spy);
    try {
      renderWithData(<Header />);
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      const pending = await screen.findByRole("button", { name: "Refreshing…" });
      expect(pending.hasAttribute("disabled")).toBe(true);
      expect(spy.mock.calls.filter(([url]) => url.includes("/refresh"))).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** Opens the reviewer pill's popover (instant on focus) and reads its text. */
const reviewerPopoverText = (container: HTMLElement): string | null => {
  const pill = container.querySelector<HTMLElement>(".reviewer-pill");
  if (!pill) throw new Error("no reviewer pill rendered");
  fireEvent.focus(pill);
  return container.querySelector(".reviewer-popover")?.textContent ?? null;
};

/** A session whose PR carries the given state/draftness, for the status chip. */
const sessionWith = (state: PrGithubState, isDraft = false): ReturnType<typeof makeSession> =>
  makeSession({ pr: { ...makeSession().pr, state, isDraft } });

describe("Header — checks chip and review pill", () => {
  beforeEach(() => resetUi());

  it("falls back to the session's own checks/review before the poller's GET checks lands", () => {
    const { container } = renderWithData(<Header />, {
      session: makeSession({
        viewerLogin: "octouser",
        pr: {
          ...makeSession().pr,
          checks: makeChecksRollup({
            overall: "failure",
            checks: [
              {
                name: "build",
                status: "COMPLETED",
                conclusion: "FAILURE",
                url: "https://x/runs/1",
                startedAt: null,
                completedAt: null,
              },
            ],
          }),
          review: makeReviewState({
            decision: "approved",
            approvedBy: ["alice"],
            reviewers: [makeReviewer({ login: "alice", state: "APPROVED" })],
          }),
        },
      }),
      // No `checks` fixture passed — the GET checks query never resolves.
    });
    expect(screen.getByText("✗ 1")).toBeTruthy();
    expect(screen.getByText("✓ alice")).toBeTruthy();
    expect(reviewerPopoverText(container)).toContain("alice");
  });

  it("prefers the poller-backed GET checks response once it lands, over the session's own snapshot", () => {
    const { container } = renderWithData(<Header />, {
      session: makeSession({
        viewerLogin: "octouser",
        pr: {
          ...makeSession().pr,
          checks: makeChecksRollup({ overall: "failure", checks: [] }),
          review: makeReviewState({
            decision: "changes_requested",
            changesRequestedBy: ["alice"],
            reviewers: [makeReviewer({ login: "alice", state: "CHANGES_REQUESTED" })],
          }),
        },
      }),
      checks: makeChecksPayload({
        checks: makeChecksRollup({
          overall: "success",
          checks: [
            {
              name: "build",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              url: "https://x/runs/1",
              startedAt: null,
              completedAt: null,
            },
          ],
        }),
        review: makeReviewState({
          decision: "requested",
          awaiting: ["bob"],
          reviewers: [makeReviewer({ login: "bob", state: "REQUESTED" })],
        }),
      }),
    });
    expect(screen.getByText("✓ 1")).toBeTruthy();
    expect(screen.getByText("… bob")).toBeTruthy();
    const popover = reviewerPopoverText(container);
    expect(popover).toContain("bob");
    expect(popover).not.toContain("alice");
  });

  it("renders no checks chip when there are no checks, but still a reviewer pill", () => {
    // `makeSession()`'s viewerLogin is null by default (an unresolved
    // viewer — see its own doc), which locks reviewer management: F7
    // (adversarial review) is exactly this case with zero reviewers — the
    // pill must say "No reviewers", not the inviting "Add reviewer" text a
    // locked pill can't act on (its popover withholds the "Add reviewer…"
    // row entirely while locked).
    const { container } = renderWithData(<Header />);
    expect(container.querySelector(".checks-chip")).toBeNull();
    expect(container.querySelector(".reviewer-pill")!.textContent).toBe("No reviewers");
  });

  it("still says 'Add reviewer' when the viewer IS known and the PR is open, for contrast", () => {
    const { container } = renderWithData(<Header />, {
      session: makeSession({ viewerLogin: "octouser" }),
    });
    expect(container.querySelector(".reviewer-pill")!.textContent).toBe("Add reviewer");
  });

  it("locks reviewer/assignee add-remove-request on a MERGED PR — GitHub 422s those mutations once it's no longer open", () => {
    const session = makeSession({
      viewerLogin: "octouser",
      pr: {
        ...makeSession().pr,
        state: "MERGED",
        review: makeReviewState({
          decision: "approved",
          approvedBy: ["alice"],
          reviewers: [makeReviewer({ login: "alice", state: "APPROVED" })],
        }),
        assignees: [{ login: "bob" }],
      },
    });
    const { container } = renderWithData(<Header />, { session });
    const reviewerPill = container.querySelector<HTMLElement>(".reviewer-pill")!;
    fireEvent.focus(reviewerPill);
    const reviewerPopover = container.querySelector(".reviewer-popover")!;
    expect(reviewerPopover.textContent).toContain("alice");
    expect(reviewerPopover.querySelector(".reviewer-request-btn")).toBeNull();
    expect(reviewerPopover.querySelector(".person-picker-input")).toBeNull();

    const assigneePill = container.querySelector<HTMLElement>(".assignee-pill")!;
    fireEvent.focus(assigneePill);
    const assigneePopover = container.querySelector(".assignee-popover")!;
    expect(assigneePopover.textContent).toContain("bob");
    expect(assigneePopover.querySelector(".reviewer-remove-btn")).toBeNull();
    expect(assigneePopover.querySelector(".person-picker-input")).toBeNull();
  });

  it("locks reviewer/assignee add-remove-request while the viewer is unknown (session built offline)", () => {
    const session = makeSession({
      viewerLogin: null,
      pr: {
        ...makeSession().pr,
        review: makeReviewState({
          decision: "approved",
          approvedBy: ["alice"],
          reviewers: [makeReviewer({ login: "alice", state: "APPROVED" })],
        }),
        assignees: [{ login: "bob" }],
      },
    });
    const { container } = renderWithData(<Header />, { session });
    const reviewerPill = container.querySelector<HTMLElement>(".reviewer-pill")!;
    fireEvent.focus(reviewerPill);
    const reviewerPopover = container.querySelector(".reviewer-popover")!;
    expect(reviewerPopover.querySelector(".reviewer-request-btn")).toBeNull();
    expect(reviewerPopover.querySelector(".person-picker-input")).toBeNull();
  });

  it("does NOT lock a normal OPEN PR with a known viewer", () => {
    const session = makeSession({
      viewerLogin: "octouser",
      pr: {
        ...makeSession().pr,
        state: "OPEN",
        review: makeReviewState({
          decision: "approved",
          approvedBy: ["alice"],
          reviewers: [makeReviewer({ login: "alice", state: "APPROVED" })],
        }),
      },
    });
    const { container } = renderWithData(<Header />, { session });
    const reviewerPill = container.querySelector<HTMLElement>(".reviewer-pill")!;
    fireEvent.focus(reviewerPill);
    const reviewerPopover = container.querySelector(".reviewer-popover")!;
    expect(reviewerPopover.querySelector(".reviewer-request-btn")).toBeTruthy();
    expect(reviewerPopover.querySelector(".person-picker-input")).toBeTruthy();
  });

  it("excludes the PR author from the reviewer typeahead", () => {
    const session = makeSession({
      viewerLogin: "octouser",
      pr: { ...makeSession().pr, author: "octocat", review: makeReviewState({ reviewers: [] }) },
    });
    const { container } = renderWithData(<Header />, {
      session,
      mentionable: {
        users: [
          { login: "octocat", name: "The Author" },
          { login: "dana", name: "Dana" },
        ],
      },
    });
    const reviewerPill = container.querySelector<HTMLElement>(".reviewer-pill")!;
    fireEvent.focus(reviewerPill);
    const reviewerPopover = container.querySelector(".reviewer-popover")!;
    const input = reviewerPopover.querySelector<HTMLInputElement>(".person-picker-input")!;
    fireEvent.focus(input);
    // Portaled to `document.body` (see PersonPicker.tsx's module doc) — NOT
    // a descendant of `reviewerPopover` any more, escaping the popover's
    // own `overflow: auto` row list so the candidates aren't clipped inside
    // it.
    const logins = [...document.body.querySelectorAll(".person-picker-login")].map(
      (el) => el.textContent,
    );
    expect(logins).toEqual(["@dana"]);
  });
});

describe("Header — PR status chip", () => {
  beforeEach(() => resetUi());

  it.each([
    ["OPEN", false, "open"],
    ["MERGED", false, "merged"],
    ["CLOSED", false, "closed"],
    ["OPEN", true, "draft"],
    // Merged/closed win over draftness — GitHub never shows a merged draft.
    ["MERGED", true, "merged"],
  ] as const)("renders %s (draft: %s) as a '%s' chip", (state, isDraft, label) => {
    const { container } = renderWithData(<Header />, { session: sessionWith(state, isDraft) });
    const chip = container.querySelector(".pr-state-chip");
    expect(chip?.textContent).toBe(label);
    expect(chip?.className).toContain(`pr-state-${label}`);
  });

  it("has no separate draft chip — draftness lives in the status chip", () => {
    const { container } = renderWithData(<Header />, { session: sessionWith("OPEN", true) });
    expect(container.querySelectorAll(".pr-state-chip")).toHaveLength(1);
    expect(screen.getByText("draft").className).toContain("pr-state-chip");
  });

  it("prefers the poller-refreshed state, so a merge while viewing flips the chip", () => {
    const { container } = renderWithData(<Header />, {
      session: sessionWith("OPEN"),
      checks: makeChecksPayload({ prState: "MERGED", isDraft: false }),
    });
    expect(container.querySelector(".pr-state-chip")?.textContent).toBe("merged");
  });

  it("falls back to the session's state while the poller has never reported one", () => {
    const { container } = renderWithData(<Header />, {
      session: sessionWith("CLOSED"),
      checks: makeChecksPayload({}),
    });
    expect(container.querySelector(".pr-state-chip")?.textContent).toBe("closed");
  });

  it("clicking Refresh flips a stale chip to the rebuilt session's state immediately", async () => {
    // The regression this pins: refreshPr replaced the session but left the
    // checks cache — the header's PREFERRED source — holding the poller's
    // pre-merge observation, so "Up to date" toasted beside a wrong "open"
    // chip for up to a 30s poll tick. Driven through the REAL refresh action
    // against the app's own query client, at the fetch level.
    const merged = sessionWith("MERGED");
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.includes("/refresh")
                ? merged
                : url.includes("/checks")
                  ? makeChecksPayload({ prState: "MERGED" })
                  : url.includes("/review")
                    ? emptyReview
                    : url.includes("/notes")
                      ? { notes: [] }
                      : {},
            ),
        }),
      ),
    );
    try {
      appQueryClient.setQueryData(connectivityKey, onlineConnectivity);
      appQueryClient.setQueryData(sessionKey(fixtureRef), sessionWith("OPEN"));
      appQueryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
      appQueryClient.setQueryData(statusKey(fixtureRef), unchangedStatus);
      // The poller's pre-merge observation, cached before the merge landed.
      appQueryClient.setQueryData(checksKey(fixtureRef), makeChecksPayload({ prState: "OPEN" }));
      const { container } = render(
        <QueryClientProvider client={appQueryClient}>
          <Header />
        </QueryClientProvider>,
      );
      expect(container.querySelector(".pr-state-chip")?.textContent).toBe("open");
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() =>
        expect(container.querySelector(".pr-state-chip")?.textContent).toBe("merged"),
      );
    } finally {
      vi.unstubAllGlobals();
      appQueryClient.clear();
    }
  });
});

/** Not natively focusable (a plain `<span>`), so — unlike `tooltipTextOf`'s
 * button targets — this opens the shared `<Tooltip>` via hover-intent with
 * fake timers, the same pattern `CourtIndicator.test.tsx` uses. */
const hoverTooltipTextOf = (trigger: HTMLElement): string | null => {
  vi.useFakeTimers();
  fireEvent.mouseEnter(trigger);
  act(() => {
    vi.advanceTimersByTime(400);
  });
  const tooltip = screen.queryByRole("tooltip");
  return tooltip?.textContent ?? null;
};

describe("Header — status chip tooltip (#9)", () => {
  beforeEach(() => resetUi());
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows who merged, into what, and when, with the commit oid linked", () => {
    const { container } = renderWithData(<Header />, {
      session: makeSession({
        pr: {
          ...makeSession().pr,
          state: "MERGED",
          lifecycle: makeLifecycle({
            merged: {
              by: "octocat",
              at: "2026-08-31T17:46:38Z",
              commitOid: "66fbcf378682285ca51c75a55563974792db53cf",
              into: "main",
            },
          }),
        },
      }),
    });
    const chip = container.querySelector<HTMLElement>(".pr-state-chip")!;
    const text = hoverTooltipTextOf(chip);
    expect(text).toContain("Merged by octocat into main");
    const link = screen.getByRole("link", { name: "66fbcf3" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/octo/purr/commit/66fbcf378682285ca51c75a55563974792db53cf",
    );
  });

  it("shows a bare 'Closed' tooltip for a PR closed without merging", () => {
    const { container } = renderWithData(<Header />, {
      session: makeSession({
        pr: {
          ...makeSession().pr,
          state: "CLOSED",
          lifecycle: makeLifecycle({ closedAt: "2026-08-31T18:00:00Z" }),
        },
      }),
    });
    const chip = container.querySelector<HTMLElement>(".pr-state-chip")!;
    expect(hoverTooltipTextOf(chip)).toContain("Closed");
  });

  it("shows no tooltip for an open or draft PR", () => {
    const { container } = renderWithData(<Header />, { session: sessionWith("OPEN") });
    const chip = container.querySelector<HTMLElement>(".pr-state-chip")!;
    expect(hoverTooltipTextOf(chip)).toBeNull();
  });

  // F8 (adversarial review): the merged-by tooltip's trigger is a bare
  // `<span>`, which `<Tooltip>` never wires focus/tabIndex for on its own —
  // the merge details were mouse-only.
  it("the merged-by chip is keyboard-focusable, and focus opens the tooltip (F8)", () => {
    const { container } = renderWithData(<Header />, {
      session: makeSession({
        pr: {
          ...makeSession().pr,
          state: "MERGED",
          lifecycle: makeLifecycle({
            merged: { by: "octocat", at: "2026-08-31T17:46:38Z", commitOid: null, into: "main" },
          }),
        },
      }),
    });
    const chip = container.querySelector<HTMLElement>(".pr-state-chip")!;
    expect(chip.getAttribute("tabindex")).toBe("0");
    fireEvent.focus(chip);
    expect(screen.getByRole("tooltip").textContent).toContain("Merged by octocat into main");
  });
});

/**
 * F4 (adversarial review): the court chip used to render off
 * `review?.threads ?? []` — indistinguishable from "genuinely zero
 * unresolved threads" while `useReview` was still loading, so it flashed
 * whatever verdict the thread-blind rules landed on and then flipped the
 * instant the real threads arrived. `renderWithData` always seeds
 * `reviewKey` (even to `emptyReview`), so this needs a manual
 * `QueryClient` left without that key set at all — a true "still loading"
 * `useReview()`, not an already-resolved empty one.
 */
describe("Header — court chip held until the review payload loads (F4)", () => {
  beforeEach(() => resetUi());

  it("renders no court chip before useReview resolves, then the real verdict once it does", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession({ viewerLogin: "octouser" }));
    client.setQueryData(statusKey(fixtureRef), unchangedStatus);
    // `reviewKey` deliberately left unset — `useReview()` is still loading.

    const { container } = render(
      <QueryClientProvider client={client}>
        <Header />
      </QueryClientProvider>,
    );
    expect(container.querySelector(".court-chip")).toBeNull();

    // The review payload lands, with an unresolved thread awaiting the
    // author — the verdict the pre-load render could never have guessed.
    // `setQueryData`'s subscriber notification is batched onto a microtask
    // (TanStack Query's own `notifyManager`), so the DOM update lands one
    // tick after this call returns — `waitFor` is the real wait, not a
    // synchronous `act`.
    client.setQueryData(
      reviewKey(fixtureRef),
      makeReview({ threads: [makeThread({ comments: [makeComment({ author: "alice" })] })] }),
    );

    await waitFor(() => expect(container.querySelector(".court-chip")).toBeTruthy());
  });
});

describe("headMoved toast", () => {
  /** A second PR (unchanged) for the multi-tab dedup scenario. */
  const otherRef: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };

  beforeEach(() => resetUi());

  it("toasts once, but never again for the same drift on an A→B→A tab switch, and tracks PRs independently", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(
      statusKey(fixtureRef),
      makeStatus({ changed: true, headMoved: true, updatedAt: "t1" }),
    );
    client.setQueryData(sessionKey(otherRef), makeSession({ repo: "octo/widgets" }));
    client.setQueryData(reviewKey(otherRef), emptyReview);
    client.setQueryData(statusKey(otherRef), unchangedStatus);

    render(
      <QueryClientProvider client={client}>
        <Header />
      </QueryClientProvider>,
    );

    // Active on PR A (fixtureRef), which has undetected drift: toasts once.
    expect(useUi.getState().toast).toBe("New commits on this PR — refresh");
    act(() => useUi.setState({ toast: null }));

    // Switch to PR B, which is unchanged — no toast, and PR A's drift stays
    // untouched (it hasn't been refreshed).
    act(() => useUi.setState({ pr: otherRef }));
    expect(useUi.getState().toast).toBeNull();

    // Back to PR A: the SAME still-unrefreshed drift (same `updatedAt`) must
    // not re-toast just because the tab round-tripped through another PR.
    act(() => useUi.setState({ pr: fixtureRef }));
    expect(useUi.getState().toast).toBeNull();
  });

  it("toasts again for a genuinely new drift once the previous one is resolved", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(
      statusKey(fixtureRef),
      makeStatus({ changed: true, headMoved: true, updatedAt: "t1" }),
    );

    render(
      <QueryClientProvider client={client}>
        <Header />
      </QueryClientProvider>,
    );
    expect(useUi.getState().toast).toBe("New commits on this PR — refresh");
    act(() => useUi.setState({ toast: null }));

    // A refresh clears the drift (as actions.ts's `refresh()` does). The
    // cache update lands via react-query's (microtask-batched) notify
    // manager, so it must be awaited rather than asserted synchronously.
    act(() => {
      client.setQueryData(statusKey(fixtureRef), unchangedStatus);
    });
    // Waits on a plain DOM check (no side-effecting fireEvent inside the
    // polling callback — firing focus/blur repeatedly while react-query's
    // cache update is still landing fights the very state this is waiting
    // to settle). Only once it's settled does a single focus/blur pair read
    // the tooltip content, same as the synchronous checks above.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Refresh" }).querySelector(".refresh-dot"),
      ).toBeNull();
    });
    expect(tooltipTextOf(screen.getByRole("button", { name: "Refresh" }))).toBe(
      "Re-fetch the PR (R)",
    );
    expect(useUi.getState().toast).toBeNull();

    // More commits land upstream — a genuinely new `updatedAt` — and get
    // their own toast, not suppressed by the earlier (now-stale) key.
    act(() => {
      client.setQueryData(
        statusKey(fixtureRef),
        makeStatus({ changed: true, headMoved: true, updatedAt: "t2" }),
      );
    });
    await waitFor(() => {
      expect(useUi.getState().toast).toBe("New commits on this PR — refresh");
    });
  });
});

// History moved into `ContentHead` (next to Folder view) — it only ever
// works with an active file/folder in view, which the header can't gate on
// as directly as the content pane can. See `ContentHead.test.tsx` for its
// coverage now.
describe("Header no longer has a History button", () => {
  beforeEach(() => resetUi());

  it("has no History button — it moved to ContentHead, next to Folder view", () => {
    resetUi({ path: "src/widget.ts" });
    renderWithData(<Header />);
    expect(screen.queryByRole("button", { name: "History" })).toBeNull();
  });
});

describe("Header row 1 — title ellipsis + the settings slot", () => {
  beforeEach(() => resetUi());

  it("hovering/focusing an actually-truncated title reveals the full title in a rich tooltip", () => {
    // jsdom lays nothing out (scrollWidth/clientWidth are always 0), so
    // truncation has to be simulated — see `useIsTruncated`'s doc and this
    // helper's. The stub has to stay live through the assertion too, not
    // just the render call: a query-driven component like `Header` can
    // still re-render (and thus re-run the ref callback) after `render()`
    // itself returns, and reverting the stub in between would flip the ref
    // callback's very next measurement back to "not truncated".
    withTruncatedElements(() => {
      renderWithData(<Header />);
      const link = screen.getByRole("link", { name: /#7.*Add widgets/ });
      expect(tooltipTextOf(link)).toBe("Add widgets");
    });
  });

  // NIT fix: the shared `<Tooltip>` primitive has no overflow detection of
  // its own, so without `useIsTruncated` gating it, a title that ISN'T
  // actually clipped would still pop a tooltip that just repeats the
  // visible text. Default (non-stubbed) jsdom geometry — scrollWidth ==
  // clientWidth == 0 — is itself the "not truncated" case here.
  it("renders no tooltip at all on a title that isn't actually truncated", () => {
    renderWithData(<Header />);
    const link = screen.getByRole("link", { name: /#7.*Add widgets/ });
    fireEvent.focus(link);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.blur(link);
  });

  it("renders the settings cogwheel in the row-1 settings slot, beside the title", () => {
    // The theme switcher moved INTO the Settings modal (with color vision);
    // the slot itself now holds the gear that opens it.
    const { container } = renderWithData(<Header />);
    const row1 = container.querySelector(".topbar-identity");
    expect(row1).toBeTruthy();
    expect(row1?.querySelector(".theme-toggle")).toBeNull();
    const gear = row1?.querySelector('button[aria-label="Settings"]');
    expect(gear).toBeTruthy();
    fireEvent.click(gear!);
    expect(useUi.getState().activeModal).toBe("settings");
  });
});

describe("Header's icon buttons — Inbox / Notes / Search / Refresh", () => {
  beforeEach(() => resetUi());

  it.each([
    ["Inbox", "Review inbox — respond to feedback thread by thread (i)"],
    ["Notes", "Notes"],
    ["Search", "Search the PR diff or repo (s)"],
    ["Refresh", "Re-fetch the PR (R)"],
  ])("the %s button has an aria-label and a tooltip explaining it", (name, tooltip) => {
    renderWithData(<Header />);
    const button = screen.getByRole("button", { name });
    expect(button.getAttribute("aria-label")).toBe(name);
    expect(tooltipTextOf(button)).toBe(tooltip);
  });

  it("Inbox and Notes keep their aria-pressed toggle state as icon buttons", () => {
    renderWithData(<Header />);
    const inbox = screen.getByRole("button", { name: "Inbox" });
    const notes = screen.getByRole("button", { name: "Notes" });
    expect(inbox.className).toContain("btn-toggle");
    expect(notes.className).toContain("btn-toggle");
    expect(inbox.getAttribute("aria-pressed")).toBe("false");
    expect(notes.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(inbox);
    expect(useUi.getState().inboxOpen).toBe(true);
    expect(screen.getByRole("button", { name: "Inbox" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the inbox unresolved-count badge and the refresh dot on the icon buttons", () => {
    renderWithData(<Header />, {
      status: makeStatus({ changed: true, headMoved: true }),
      review: makeReview({ threads: [makeThread()] }),
    });
    // The badge alone isn't enough — `aria-label` replaces the whole
    // subtree for assistive tech, so the accessible NAME has to carry the
    // count too (see the a11y regression tests below); this query matches
    // on that same name, then still checks the sighted `.pill` badge.
    const inbox = screen.getByRole("button", { name: /Inbox.*1/ });
    expect(inbox.querySelector(".pill")?.textContent).toBe("1");
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector(".refresh-dot")).toBeTruthy();
  });

  // Confirmed a11y regression: an `aria-label="Inbox"` (a bare string)
  // overrides the button's whole subtree for assistive tech, so a screen
  // reader lost the unresolved count the old text button's accessible name
  // ("Inbox 3", from its own text content) used to carry — the sighted
  // `.pill` badge is not itself part of the accessible name. The fix folds
  // the count INTO the label instead of leaving it to the pill alone.
  it("folds the unresolved count into the Inbox button's accessible name, not just its pill", () => {
    renderWithData(<Header />, {
      review: makeReview({
        threads: [
          makeThread({ id: "PRRT_1" }),
          makeThread({ id: "PRRT_2" }),
          makeThread({ id: "PRRT_3" }),
        ],
      }),
    });
    const inbox = screen.getByRole("button", { name: /Inbox.*3/ });
    expect(inbox.getAttribute("aria-label")).toBe("Inbox, 3 unresolved");
    expect(inbox.querySelector(".pill")?.textContent).toBe("3");
  });

  it("folds the note count into the Notes button's accessible name, not just its pill", () => {
    renderWithData(<Header />, {
      notes: makeNotes([makeNote({ name: "bug" }), makeNote({ name: "feature" })]),
    });
    const notesButton = screen.getByRole("button", { name: /Notes.*2/ });
    expect(notesButton.getAttribute("aria-label")).toBe("Notes, 2");
    expect(notesButton.querySelector(".pill")?.textContent).toBe("2");
  });

  // A tag glyph here would collide with the PR browser's GitHub-label chips,
  // which is the whole reason this feature stopped being called "labels" —
  // so pin the shape, not just the wording.
  it("draws the Notes button with the lined-page glyph, not a tag", () => {
    renderWithData(<Header />);
    const icon = screen.getByRole("button", { name: "Notes" }).querySelector("svg");
    expect(icon?.querySelector("rect")).toBeTruthy();
    expect(icon?.querySelectorAll("path").length).toBe(3);
    expect(icon?.querySelector("circle")).toBeNull();
  });

  it("keeps the bare 'Inbox'/'Notes' accessible name when there's nothing to count", () => {
    renderWithData(<Header />);
    expect(screen.getByRole("button", { name: "Inbox" }).getAttribute("aria-label")).toBe("Inbox");
    expect(screen.getByRole("button", { name: "Notes" }).getAttribute("aria-label")).toBe("Notes");
  });

  // The cogwheel replaces the old inline ThemeToggle in this exact header
  // slot — theme + color vision now live in the Settings modal it opens
  // (see SettingsModal.tsx), not inline in the header.
  it("has a Settings cogwheel (replacing the old inline theme switcher) that opens the Settings modal", () => {
    resetUi();
    renderWithData(<Header />);
    expect(screen.queryByLabelText("Light")).toBeNull();
    const gear = screen.getByRole("button", { name: "Settings" });
    fireEvent.click(gear);
    expect(useUi.getState().activeModal).toBe("settings");
  });
});
