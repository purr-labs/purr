import type { ReactElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render as rtlRender, waitFor, type RenderResult } from "@testing-library/react";
import type { PrChecksPayload, ReviewerStatusPayload } from "@purr/api-types";

import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import * as actions from "../actions.ts";
import { checksKey, mentionableKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { ReviewerStrip } from "./ReviewerStrip.tsx";

/**
 * `ReviewerStrip` now renders `PersonPicker`'s "Add reviewer…" row inside its
 * popover, which reads react-query (`useMentionable`) — so every render here
 * needs a `QueryClientProvider` ancestor, which this file's shared
 * `queryClient` singleton (also read/written directly by several tests
 * below) provides. Shadows the plain `render` import so every existing call
 * site below needs no change.
 */
const render = (ui: ReactElement): RenderResult =>
  rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });

/**
 * A fetch stub that holds the re-request POST open until `release` is called.
 * These tests drive the REAL action at the fetch level rather than mocking
 * `requestReviewerAgain`: the mocked versions of the two tests below could not
 * see the guard at all (they exercised a component-local `useState` that no
 * longer exists), and would have passed with the guard deleted outright.
 */
const heldRequest = (): {
  spy: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>>;
  release: () => void;
  posts: () => number;
} => {
  // Assigned synchronously by the Promise executor below, hence the assertion.
  let unblock!: () => void;
  const held = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const payload: PrChecksPayload = {
    checks: { overall: "none", checks: [] },
    reviewers: [],
  };
  const spy = vi.fn((url: string) =>
    url.includes("/review/reviewers/request")
      ? held.then(() => ({ ok: true, json: () => Promise.resolve(payload) }))
      : Promise.resolve({ ok: true, json: () => Promise.resolve(payload) }),
  );
  return {
    spy,
    release: () => unblock(),
    posts: () => spy.mock.calls.filter(([url]) => url.includes("/review/reviewers/request")).length,
  };
};

/** Focus opens the pill's popover instantly (hoverDelayMs: 0), same as the
 * checks chip — the per-reviewer rows and their actions live inside it. */
const openPopover = (container: HTMLElement): HTMLElement => {
  const pill = container.querySelector<HTMLElement>(".reviewer-pill");
  if (!pill) throw new Error("no reviewer pill rendered");
  fireEvent.focus(pill);
  const popover = container.querySelector<HTMLElement>(".reviewer-popover");
  if (!popover) throw new Error("popover did not open");
  return popover;
};

const requestButton = (container: HTMLElement): HTMLButtonElement => {
  const button = container.querySelector<HTMLButtonElement>(".reviewer-request-btn");
  if (!button) throw new Error("no re-request button rendered");
  return button;
};

const removeButton = (container: HTMLElement): HTMLButtonElement => {
  const button = container.querySelector<HTMLButtonElement>(".reviewer-remove-btn");
  if (!button) throw new Error("no remove button rendered");
  return button;
};

/** Renders the strip and opens its popover onto alice's re-request button. */
const renderOpen = (reviewers: ReviewerStatusPayload[], viewerLogin?: string): RenderResult => {
  const result = render(<ReviewerStrip reviewers={reviewers} viewerLogin={viewerLogin ?? null} />);
  openPopover(result.container);
  return result;
};

const reviewer = (overrides: Partial<ReviewerStatusPayload> = {}): ReviewerStatusPayload => ({
  login: "alice",
  state: "REQUESTED",
  reviewedCommitOid: null,
  stale: false,
  ...overrides,
});

describe("ReviewerStrip", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef });
    queryClient.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    // `vi.spyOn(actions, …)` in the argument-passing test below would otherwise
    // stay installed for the rest of the file, and every fetch-level test here
    // would silently exercise the mock instead of the real action.
    vi.restoreAllMocks();
  });

  it("still renders the pill for an empty reviewer list, worded as an invitation to add one", () => {
    // Reviewer management became a sanctioned mutation (v2.6 addendum) —
    // adding the FIRST reviewer has to be reachable from somewhere, so the
    // pill no longer disappears just because nobody's been asked yet.
    const { container } = render(<ReviewerStrip reviewers={[]} viewerLogin="octouser" />);
    expect(container.querySelector(".reviewer-pill")!.textContent).toBe("Add reviewer");
  });

  describe("pill wording — always exactly one pill", () => {
    it("shows the viewer's own login when they are the only reviewer", () => {
      const { container } = render(
        <ReviewerStrip reviewers={[reviewer({ login: "octouser" })]} viewerLogin="octouser" />,
      );
      expect(container.querySelectorAll(".reviewer-pill")).toHaveLength(1);
      expect(container.querySelector(".reviewer-pill")!.textContent).toBe("octouser");
    });

    it("shows 'viewer + n' when the viewer is among several", () => {
      const { container } = render(
        <ReviewerStrip
          reviewers={[
            reviewer({ login: "octouser" }),
            reviewer({ login: "alice", state: "APPROVED" }),
            reviewer({ login: "bob", state: "COMMENTED" }),
          ]}
          viewerLogin="octouser"
        />,
      );
      expect(container.querySelectorAll(".reviewer-pill")).toHaveLength(1);
      expect(container.querySelector(".reviewer-pill")!.textContent).toBe("octouser + 2");
    });

    it("shows a bare count when the viewer is not among the reviewers", () => {
      const { container } = render(
        <ReviewerStrip
          reviewers={[reviewer({ login: "alice" }), reviewer({ login: "bob" })]}
          viewerLogin="octouser"
        />,
      );
      expect(container.querySelector(".reviewer-pill")!.textContent).toBe("2 reviewers");
    });

    it("uses the singular for one non-viewer reviewer", () => {
      const { container } = render(
        <ReviewerStrip reviewers={[reviewer({ login: "alice" })]} viewerLogin="octouser" />,
      );
      expect(container.querySelector(".reviewer-pill")!.textContent).toBe("1 reviewer");
    });

    it("falls back to the count wording when the viewer is unknown (session built offline)", () => {
      const { container } = render(
        <ReviewerStrip reviewers={[reviewer({ login: "octouser" })]} viewerLogin={null} />,
      );
      expect(container.querySelector(".reviewer-pill")!.textContent).toBe("1 reviewer");
    });

    it("offers NO re-request actions while the viewer is unknown — any row could be the viewer's own", () => {
      // With `viewerLogin: null` the old `login !== viewerLogin` check was
      // true for EVERY row, enabling a self-re-request GitHub rejects with a
      // 422. Read-only rows are the honest degradation; the buttons return
      // once a refresh resolves the viewer.
      const { container } = render(
        <ReviewerStrip
          reviewers={[
            reviewer({ login: "octouser", state: "APPROVED" }),
            reviewer({ login: "alice", state: "CHANGES_REQUESTED" }),
          ]}
          viewerLogin={null}
        />,
      );
      const popover = openPopover(container);
      expect(popover.querySelectorAll(".reviewer-row")).toHaveLength(2);
      expect(popover.querySelector(".reviewer-request-btn")).toBeNull();
    });
  });

  describe("popover — every reviewer, their state, and the actions", () => {
    it("exposes the popover as a disclosure dialog, and the pill's name is its visible text", () => {
      // NOT role=tooltip/aria-describedby: that flattens the rows to a
      // description string, and a screen reader would never hear the
      // re-request BUTTONS inside. No aria-label either — the accessible
      // name must contain the visible text (WCAG label-in-name).
      const { container } = render(
        <ReviewerStrip
          reviewers={[reviewer({ login: "octouser" }), reviewer({ login: "alice" })]}
          viewerLogin="octouser"
        />,
      );
      const pill = container.querySelector(".reviewer-pill")!;
      expect(pill.getAttribute("aria-label")).toBeNull();
      expect(pill.getAttribute("aria-describedby")).toBeNull();
      expect(pill.getAttribute("aria-haspopup")).toBe("dialog");
      expect(pill.getAttribute("aria-expanded")).toBe("false");
      fireEvent.focus(pill);
      expect(pill.getAttribute("aria-expanded")).toBe("true");
      const popover = container.querySelector(".reviewer-popover")!;
      expect(popover.getAttribute("role")).toBe("dialog");
      expect(popover.getAttribute("aria-label")).toBe("Reviewers");
      expect(pill.getAttribute("aria-controls")).toBe(popover.id);
    });

    it("lists every reviewer with their state on focus", () => {
      const { container } = render(
        <ReviewerStrip
          reviewers={[
            reviewer({ login: "alice", state: "APPROVED" }),
            reviewer({ login: "bob", state: "CHANGES_REQUESTED" }),
            reviewer({ login: "carol", state: "REQUESTED" }),
          ]}
          viewerLogin="octouser"
        />,
      );
      const popover = openPopover(container);
      const rows = [...popover.querySelectorAll(".reviewer-row")].map((row) => row.textContent);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toContain("alice");
      expect(rows[0]).toContain("approved");
      expect(rows[1]).toContain("bob");
      expect(rows[1]).toContain("requested changes");
      expect(rows[2]).toContain("carol");
      expect(rows[2]).toContain("review requested");
    });

    it("marks a stale review in its row and dashes the pill border", () => {
      const { container } = render(
        <ReviewerStrip
          reviewers={[reviewer({ login: "alice", state: "APPROVED", stale: true })]}
          viewerLogin="octouser"
        />,
      );
      expect(container.querySelector(".reviewer-pill-stale")).toBeTruthy();
      expect(openPopover(container).textContent).toContain("stale");
    });

    it("shows no re-request button for a bare request or a pending review", () => {
      for (const state of ["REQUESTED", "PENDING"] as const) {
        const { container, unmount } = render(
          <ReviewerStrip reviewers={[reviewer({ state })]} viewerLogin="octouser" />,
        );
        openPopover(container);
        expect(container.querySelector(".reviewer-request-btn"), state).toBeNull();
        unmount();
      }
    });

    it("shows a re-request button for every completed review (approved, changes requested, commented, dismissed)", () => {
      for (const state of ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"] as const) {
        const { container, unmount } = render(
          <ReviewerStrip reviewers={[reviewer({ state })]} viewerLogin="octouser" />,
        );
        openPopover(container);
        expect(container.querySelector(".reviewer-request-btn"), state).toBeTruthy();
        unmount();
      }
    });

    it("marks the viewer's own row and gives it no action — you can't re-request your own review", () => {
      const { container } = render(
        <ReviewerStrip
          reviewers={[
            reviewer({ login: "octouser", state: "APPROVED" }),
            reviewer({ login: "alice", state: "APPROVED" }),
          ]}
          viewerLogin="octouser"
        />,
      );
      const popover = openPopover(container);
      const rows = [...popover.querySelectorAll(".reviewer-row")];
      expect(rows[0]!.textContent).toContain("octouser (you)");
      expect(rows[0]!.querySelector(".reviewer-request-btn")).toBeNull();
      expect(rows[1]!.querySelector(".reviewer-request-btn")).toBeTruthy();
    });
  });

  describe("re-request action — real action through a fetch stub", () => {
    it("clicking re-request calls the action with that reviewer's login", async () => {
      const spy = vi.spyOn(actions, "requestReviewerAgain").mockResolvedValue(undefined);
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      fireEvent.click(requestButton(container));
      await waitFor(() => expect(spy).toHaveBeenCalledWith("alice"));
    });

    it("disables the button and shows a pending label while the request is in flight", async () => {
      const { spy, release } = heldRequest();
      vi.stubGlobal("fetch", spy);
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      const button = requestButton(container);
      fireEvent.click(button);
      await waitFor(() => expect(button.disabled).toBe(true));
      expect(button.textContent).toBe("requesting…");
      release();
      await waitFor(() => expect(button.disabled).toBe(false));
      expect(button.textContent).toBe("↻ re-request");
    });

    it("a second click while pending does not fire a second request (single-flight)", async () => {
      const { spy, release, posts } = heldRequest();
      vi.stubGlobal("fetch", spy);
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      const button = requestButton(container);
      // Two clicks in ONE task: React has not re-rendered the disabled attribute
      // yet, so only the action-layer guard can drop the second — which is the
      // guarantee this test is named for.
      fireEvent.click(button);
      fireEvent.click(button);
      expect(posts()).toBe(1);
      release();
      await waitFor(() => expect(button.disabled).toBe(false));
      expect(posts()).toBe(1);
    });

    it("a popover REOPENED mid-request still reads as pending, and its click is a no-op", async () => {
      // The registry (not component state) carries the pending flag: the
      // popover unmounts on every close, and a strip remounted on a tab
      // switch must still show the in-flight request as pending — same
      // lesson as the old per-chip button (see requestReviewerAgain's doc).
      const { spy, release, posts } = heldRequest();
      vi.stubGlobal("fetch", spy);
      const first = renderOpen([reviewer({ login: "alice", state: "APPROVED" })], "octouser");
      fireEvent.click(requestButton(first.container));
      await waitFor(() => expect(requestButton(first.container).disabled).toBe(true));
      first.unmount();
      const second = renderOpen([reviewer({ login: "alice", state: "APPROVED" })], "octouser");
      const remounted = requestButton(second.container);
      expect(remounted.disabled).toBe(true);
      expect(remounted.textContent).toBe("requesting…");
      release();
      await waitFor(() => expect(requestButton(second.container).disabled).toBe(false));
      expect(posts()).toBe(1);
    });

    it("keys the guard per PR, so the same login stays actionable on another PR", async () => {
      const { spy, release, posts } = heldRequest();
      vi.stubGlobal("fetch", spy);
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      fireEvent.click(requestButton(container));
      await waitFor(() => expect(requestButton(container).disabled).toBe(true));
      // Same reviewer, different PR: a login can be requested on several at once.
      useUi.setState({ pr: { owner: "octo", repo: "purr", number: 8 } });
      await waitFor(() => expect(requestButton(container).disabled).toBe(false));
      fireEvent.click(requestButton(container));
      expect(posts()).toBe(2);
      release();
    });

    it("writes the refreshed checks payload into the cache and toasts on success", async () => {
      const payload: PrChecksPayload = {
        checks: { overall: "none", checks: [] },
        reviewers: [reviewer({ login: "alice", state: "REQUESTED" })],
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(payload) })),
      );
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      fireEvent.click(requestButton(container));
      await waitFor(() => expect(queryClient.getQueryData(checksKey(fixtureRef))).toEqual(payload));
      expect(useUi.getState().toast).toBe("Review re-requested from alice");
    });

    it("toasts the failure and re-enables the button when the request fails", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "gh said no" }) }),
        ),
      );
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      fireEvent.click(requestButton(container));
      await waitFor(() =>
        expect(useUi.getState().toast).toBe("Re-request review failed: gh said no"),
      );
      expect(requestButton(container).disabled).toBe(false);
    });
  });

  describe("remove — a still-pending request only, never a submitted review", () => {
    it("shows the remove button for REQUESTED/PENDING rows, never for a completed review", () => {
      for (const state of ["REQUESTED", "PENDING"] as const) {
        const { container, unmount } = render(
          <ReviewerStrip reviewers={[reviewer({ state })]} viewerLogin="octouser" />,
        );
        openPopover(container);
        expect(container.querySelector(".reviewer-remove-btn"), state).toBeTruthy();
        unmount();
      }
      for (const state of ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"] as const) {
        const { container, unmount } = render(
          <ReviewerStrip reviewers={[reviewer({ state })]} viewerLogin="octouser" />,
        );
        openPopover(container);
        // Honest UI: GitHub has no "un-submit a review" API, so a completed
        // review's row offers re-request, never removal.
        expect(container.querySelector(".reviewer-remove-btn"), state).toBeNull();
        expect(container.querySelector(".reviewer-request-btn"), state).toBeTruthy();
        unmount();
      }
    });

    it("clicking remove calls removeReviewer with that login", async () => {
      const spy = vi.spyOn(actions, "removeReviewer").mockResolvedValue(undefined);
      const { container } = render(
        <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "REQUESTED" })]} />,
      );
      openPopover(container);
      fireEvent.click(removeButton(container));
      await waitFor(() => expect(spy).toHaveBeenCalledWith("alice"));
    });

    it("disables the remove button while in flight, and a second click is single-flighted", async () => {
      let unblock!: () => void;
      const held = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const payload: PrChecksPayload = { checks: { overall: "none", checks: [] }, reviewers: [] };
      const spy = vi.fn((url: string) =>
        url.includes("/review/reviewers") && url.endsWith("/review/reviewers")
          ? held.then(() => ({ ok: true, json: () => Promise.resolve(payload) }))
          : Promise.resolve({ ok: true, json: () => Promise.resolve(payload) }),
      );
      vi.stubGlobal("fetch", spy);
      const { container } = render(
        <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "REQUESTED" })]} />,
      );
      openPopover(container);
      const button = removeButton(container);
      fireEvent.click(button);
      fireEvent.click(button);
      await waitFor(() => expect(button.disabled).toBe(true));
      expect(spy.mock.calls.filter(([url]) => url.endsWith("/review/reviewers"))).toHaveLength(1);
      unblock();
      await waitFor(() => expect(button.disabled).toBe(false));
    });
  });

  describe("add reviewer — typeahead over the repo's mentionable users", () => {
    it("shows an 'Add reviewer…' input in the popover even with zero reviewers", () => {
      const { container } = render(<ReviewerStrip reviewers={[]} viewerLogin="octouser" />);
      const popover = openPopover(container);
      expect(popover.querySelector<HTMLInputElement>(".person-picker-input")).toBeTruthy();
    });

    it("picking a candidate calls addReviewer with the picked login, via the SAME /mentionable data every composer uses (no extra gh call)", async () => {
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [{ login: "dana", name: "Dana" }],
      });
      const spy = vi.spyOn(actions, "addReviewer").mockResolvedValue(undefined);
      const { container } = render(<ReviewerStrip reviewers={[]} viewerLogin="octouser" />);
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>(".person-picker-input")!;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "dan" } });
      const option = await waitFor(() => {
        const found = popover.querySelector<HTMLButtonElement>(".person-picker-option");
        if (!found) throw new Error("no candidate rendered yet");
        return found;
      });
      expect(option.textContent).toContain("dana");
      fireEvent.mouseDown(option);
      await waitFor(() => expect(spy).toHaveBeenCalledWith("dana"));
    });

    it("never offers the viewer's own login or an already-requested reviewer as a candidate", () => {
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [
          { login: "octouser", name: "You" },
          { login: "alice", name: "Alice" },
          { login: "dana", name: "Dana" },
        ],
      });
      const { container } = render(
        <ReviewerStrip reviewers={[reviewer({ login: "alice" })]} viewerLogin="octouser" />,
      );
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>(".person-picker-input")!;
      fireEvent.focus(input);
      const logins = [...popover.querySelectorAll(".person-picker-login")].map(
        (el) => el.textContent,
      );
      expect(logins).toEqual(["@dana"]);
    });

    it("never offers the PR author as a candidate — GitHub rejects author-as-reviewer server-side", () => {
      // Before this exclusion, a non-author viewer who picked the author
      // from this list got nothing but a generic "Add reviewer failed: ..."
      // toast with no clue why: GitHub 422s the request, and purr's own
      // validation never checked for it client-side.
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [
          { login: "author-user", name: "The Author" },
          { login: "dana", name: "Dana" },
        ],
      });
      const { container } = render(
        <ReviewerStrip reviewers={[]} viewerLogin="octouser" authorLogin="author-user" />,
      );
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>(".person-picker-input")!;
      fireEvent.focus(input);
      const logins = [...popover.querySelectorAll(".person-picker-login")].map(
        (el) => el.textContent,
      );
      expect(logins).toEqual(["@dana"]);
    });

    it("excludes the author case-insensitively", () => {
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [
          { login: "Author-User", name: "The Author" },
          { login: "dana", name: "Dana" },
        ],
      });
      const { container } = render(
        <ReviewerStrip reviewers={[]} viewerLogin="octouser" authorLogin="author-user" />,
      );
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>(".person-picker-input")!;
      fireEvent.focus(input);
      const logins = [...popover.querySelectorAll(".person-picker-login")].map(
        (el) => el.textContent,
      );
      expect(logins).toEqual(["@dana"]);
    });
  });

  describe("locked — MERGED/CLOSED PR or an unknown viewer withholds every action", () => {
    it("shows no re-request, remove, or Add-reviewer affordance when locked, but keeps the rows read-only", () => {
      const { container } = render(
        <ReviewerStrip
          reviewers={[
            reviewer({ login: "alice", state: "APPROVED" }),
            reviewer({ login: "bob", state: "REQUESTED" }),
          ]}
          viewerLogin="octouser"
          locked
        />,
      );
      const popover = openPopover(container);
      // The rows themselves are still there, informative...
      const rows = [...popover.querySelectorAll(".reviewer-row")];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).toContain("alice");
      expect(rows[1]!.textContent).toContain("bob");
      // ...but every action is gone, not merely disabled-looking.
      expect(popover.querySelector(".reviewer-request-btn")).toBeNull();
      expect(popover.querySelector(".reviewer-remove-btn")).toBeNull();
      expect(popover.querySelector(".person-picker-input")).toBeNull();
    });

    it("still shows the normal actions when NOT locked, for contrast", () => {
      const { container } = render(
        <ReviewerStrip
          reviewers={[
            reviewer({ login: "alice", state: "APPROVED" }),
            reviewer({ login: "bob", state: "REQUESTED" }),
          ]}
          viewerLogin="octouser"
        />,
      );
      const popover = openPopover(container);
      expect(popover.querySelector(".reviewer-request-btn")).toBeTruthy();
      expect(popover.querySelector(".reviewer-remove-btn")).toBeTruthy();
      expect(popover.querySelector(".person-picker-input")).toBeTruthy();
    });
  });
});
