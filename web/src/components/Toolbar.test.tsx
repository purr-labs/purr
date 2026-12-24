import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PrGithubState, PrRefPayload } from "@purr/api-types";

import {
  capabilitiesWithout,
  clientOnOrigin,
  emptyReview,
  fixtureRef,
  makeAuth,
  makeCheckStatus,
  makeChecksPayload,
  makeChecksRollup,
  makeComment,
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
  testRef,
} from "../test/fixtures.tsx";
import {
  authKey,
  checksKey,
  connectivityKey,
  reviewKey,
  sessionKey,
  statusKey,
} from "../queries.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { runExclusive, updateBranchKey } from "../lib/inflight.ts";
import { shortcutText } from "../lib/shortcuts.ts";
import { queryClient as appQueryClient } from "../queryClient.ts";
import { actingKey, installPrScope } from "../queries/acting.ts";
import { useUi } from "../store.ts";
import * as actions from "../actions.ts";
import { Toolbar } from "./Toolbar.tsx";
import { OpenTabRevisionsProvider, PrRevisionProvider } from "./PrRevisionProvider.tsx";
import { iconText } from "../test/iconText.ts";
const acting = vi.hoisted(() => ({
  login: null as string | null,
  /** When set, the login each PR's tab acts as, by PR number: what a caption must ask by its PR. */
  byPr: null as Record<number, string> | null,
}));
vi.mock("../queries/auth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/auth.ts")>()),
  useActingLogin: (pr?: { number: number } | null) =>
    acting.byPr === null ? acting.login : pr ? (acting.byPr[pr.number] ?? null) : null,
}));

/** Focus opens the shared tooltip primitive instantly (no hover-intent
 * delay), so this reads a trigger's tooltip content without needing fake
 * timers — the rich-tooltip equivalent of the old `element.title` check. */
const tooltipTextOf = (trigger: HTMLElement): string | null => {
  fireEvent.focus(trigger);
  const text = screen.getByRole("tooltip").textContent;
  fireEvent.blur(trigger);
  return text;
};

describe("Toolbar", () => {
  beforeEach(() => resetUi());

  it("renders the PR meta, churn in capsule summary, and reviewed progress", () => {
    renderWithData(<Toolbar />);
    expect(screen.getByText("#7")).toBeTruthy();
    expect(screen.getByText("Add widgets")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "PR details" })).toBeTruthy();

    // Churn is in the always-visible capsule summary
    const capsuleChurn = document.querySelector("[data-capsule-meta] [data-churn-indicator]")!;
    expect(capsuleChurn).toBeTruthy();
    expect(capsuleChurn.textContent).toContain("+12");
    expect(capsuleChurn.textContent).toContain("−4");

    // Author and Court are in the always-visible capsule
    expect(document.querySelector("[data-capsule] [data-hover-user]")?.textContent).toBe("octocat");
    const capsuleCourt = document.querySelector("[data-capsule-meta] [data-court-chip]")!;
    expect(capsuleCourt).toBeTruthy();
    expect(capsuleCourt.textContent).toContain("court");

    // Hovering churn opens its breakdown tooltip
    fireEvent.mouseEnter(capsuleChurn);
    expect(document.querySelector("[data-churn-tooltip]")).toBeTruthy();
    expect(document.querySelector("[data-churn-tooltip]")!.textContent).toContain("Hand-written");

    const dialog = openDetails();
    expect(iconText(dialog)).toMatch(/widgets.*\[arrow-right\] main/);
    expect(dialog.textContent).toContain("+12");
    expect(dialog.textContent).toContain("−4");
  });

  // The title + number ARE the GitHub affordance now — the separate
  // "open on GitHub" chip was dropped to declutter the bar.
  it("an empty stored PR URL does not suppress the title link built on the web origin", () => {
    renderWithData(<Toolbar />, {
      client: clientOnOrigin("https://ghe.example:8443"),
      session: makeSession({ pr: { ...makeSession().pr, url: "" } }),
    });
    const link = screen.getByRole("link", { name: /#7.*Add widgets/ });
    expect(link.getAttribute("href")).toBe("https://ghe.example:8443/octo/purr/pull/7");
  });

  it("links the title + number to the PR on GitHub, in a new tab", () => {
    renderWithData(<Toolbar />);
    const link = screen.getByRole("link", { name: /#7.*Add widgets/ });
    expect(link.getAttribute("href")).toBe("https://github.com/octo/purr/pull/7");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
    expect(screen.queryByRole("link", { name: "open on GitHub" })).toBeNull();
  });

  it("hides the pending-count pill when nothing is pending", () => {
    renderWithData(<Toolbar />);
    const submit = screen.getByRole("button", { name: /Review/ });
    expect(submit.querySelector("[data-pill]")).toBeNull();
  });

  it("shows the pending-count pill for unsubmitted review comments", () => {
    renderWithData(<Toolbar />, {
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
    expect(submit.querySelector("[data-pill]")?.textContent).toBe("1");
  });

  it("has no manual Sync button — implicit sync replaced it", () => {
    renderWithData(<Toolbar />);
    expect(screen.queryByRole("button", { name: /sync/i })).toBeNull();
  });

  // The Switch PR button was dropped — ⌘K and the tab strip's "+" both open
  // the selector already, and topbar real estate is scarce.
  it("has no Switch PR button — ⌘K and the tab strip's + replaced it", () => {
    renderWithData(<Toolbar />);
    expect(screen.queryByRole("button", { name: "Switch PR" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open PR" })).toBeNull();
  });

  // Pins the momentary-action convention: Refresh never carries a
  // persistent pressed/active state — the dot badge (asserted elsewhere)
  // is the only affordance for "there's something new", not a fill.
  it("the Refresh button never carries aria-pressed, even with a pending change badge", () => {
    renderWithData(<Toolbar />, { status: makeStatus({ changed: true, headMoved: true }) });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.hasAttribute("aria-pressed")).toBe(false);
    expect(refreshButton.className).not.toContain("btn-toggle");
  });

  it("shows no refresh badge while the PR is unchanged", () => {
    renderWithData(<Toolbar />, { status: makeStatus({ changed: false }) });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeNull();
    expect(tooltipTextOf(refreshButton)).toBe("Re-fetch the PR");
  });

  it("shows the refresh badge, with a head-move tooltip, once new commits are detected", () => {
    renderWithData(<Toolbar />, {
      status: makeStatus({ changed: true, headMoved: true }),
    });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
    expect(tooltipTextOf(refreshButton)).toBe("New commits upstream — click to refresh");
  });

  it("shows the refresh badge, with a different tooltip, for a non-head-move change", () => {
    renderWithData(<Toolbar />, {
      status: makeStatus({ changed: true, headMoved: false }),
    });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
    expect(tooltipTextOf(refreshButton)).toBe("PR updated upstream — click to refresh");
  });

  it("shows a retarget tooltip when only the base moved", () => {
    renderWithData(<Toolbar />, {
      status: makeStatus({ changed: true, headMoved: false, baseMoved: true }),
    });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
    expect(tooltipTextOf(refreshButton)).toBe("PR retargeted upstream — click to refresh");
  });

  it("prefers the head-moved tooltip when both head and base moved", () => {
    renderWithData(<Toolbar />, {
      status: makeStatus({ changed: true, headMoved: true, baseMoved: true }),
    });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(tooltipTextOf(refreshButton)).toBe("New commits upstream — click to refresh");
  });

  it("shows Refresh as pending and disabled while the rebuild is in flight", async () => {
    const spy = vi.fn<(url: string) => Promise<never>>(() => new Promise(() => {}));
    vi.stubGlobal("fetch", spy);
    try {
      renderWithData(<Toolbar />);
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      const pending = await screen.findByRole("button", { name: "Refreshing…" });
      expect(pending.hasAttribute("disabled")).toBe(true);
      expect(spy.mock.calls.filter(([url]) => url.includes("/refresh"))).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows the stack chip when the active tab's identity carries a stack, and opens details on click", () => {
    resetUi({
      identities: {
        L1: {
          title: "Add widgets",
          stack: {
            key: "S131",
            number: 131,
            size: 25,
            position: 23,
            baseRefName: "main",
            layers: [],
          },
          asOf: new Date().toISOString(),
        },
      },
    });
    renderWithData(<Toolbar />);
    const chip = screen.getByText("Stack #131 · 23/25");
    fireEvent.click(chip);
    expect(screen.getByRole("dialog", { name: /PR details/ })).toBeTruthy();
  });

  it("hides the stack chip when the active tab is not in a stack", () => {
    renderWithData(<Toolbar />);
    expect(screen.queryByText(/^Stack #/)).toBeNull();
  });

  // Live-review bug: plain-clicking a stack layer that was already open as a
  // background tab did nothing, because `openPrBackground` on an already-open
  // tab is a no-op. A plain click has to open AND activate (§3), so it must
  // land on `openPr` and actually flip the active tab, not just call a spy.
  it("a plain click on an already-open stack layer switches the active tab to it", () => {
    const spy = vi.spyOn(actions, "openPr");
    try {
      const otherRef: PrRefPayload = testRef(129);
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(connectivityKey, onlineConnectivity);
      client.setQueryData(sessionKey(fixtureRef), makeSession());
      client.setQueryData(reviewKey(fixtureRef), emptyReview);
      client.setQueryData(statusKey(fixtureRef), unchangedStatus);
      client.setQueryData(sessionKey(otherRef), makeSession());
      client.setQueryData(reviewKey(otherRef), emptyReview);
      client.setQueryData(statusKey(otherRef), unchangedStatus);

      resetUi({
        tabs: [fixtureRef, otherRef],
        identities: {
          L1: {
            title: "Add widgets",
            stack: {
              key: "S131",
              number: 131,
              size: 2,
              position: 23,
              baseRefName: "main",
              layers: [
                {
                  locator: fixtureRef.locator,
                  number: 7,
                  position: 23,
                  title: "Add widgets",
                  state: "OPEN",
                  isDraft: false,
                  headRefName: "widgets",
                },
                {
                  locator: otherRef.locator,
                  number: 129,
                  position: 24,
                  title: "fix(web): browse polish",
                  state: "OPEN",
                  isDraft: false,
                  headRefName: "v211/browse-polish",
                },
              ],
            },
            asOf: "2026-09-15T00:00:00Z",
          },
        },
      });

      render(
        <QueryClientProvider client={client}>
          <Toolbar />
        </QueryClientProvider>,
      );

      openDetails();
      const row = screen.getByRole("button", { name: /fix\(web\): browse polish/ });
      // Sanity: this layer really is already an open tab, not a fresh one.
      expect(
        row
          .closest("[data-testid=stack-map-row]")
          ?.querySelector("[data-testid=stack-map-open-marker]"),
      ).toBeTruthy();

      fireEvent.click(row);

      expect(spy).toHaveBeenCalledWith(
        otherRef,
        expect.objectContaining({ headRefName: "v211/browse-polish" }),
      );
      expect(useUi.getState().pr).toEqual(otherRef);
    } finally {
      spy.mockRestore();
    }
  });

  it("signed-out with an active PR tab renders no Review button or sidebar toggle, only settings", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(authKey(), {
      revision: "rev.1",
      state: "signed-out",
      reason: "keychain",
      source: null,
      host: "github.com",
      login: null,
      credentialStorage: null,
      device: null,
      appAvailable: true,
    });
    useUi.setState({ pr: fixtureRef, tabs: [fixtureRef] });

    renderWithData(<Toolbar />, { client });

    expect(screen.queryByRole("button", { name: /Review/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /sidebar/i })).toBeNull();
    expect(document.querySelector("#side-toggle")).toBeNull();
    expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
  });
});

/** Opens the PR details popover and returns its dialog element. */
const openDetails = (): HTMLElement => {
  let dialog = screen.queryByRole("dialog", { name: "PR details" });
  if (!dialog) {
    const detailsBtn = screen.getByRole("button", { name: "PR details" });
    fireEvent.click(detailsBtn);
    dialog = screen.getByRole("dialog", { name: "PR details" });
  }
  return dialog;
};

/** Opens the reviewer pill's popover (instant on focus) and reads its text. */
const reviewerPopoverText = (_container: HTMLElement): string | null => {
  let pill = document.querySelector<HTMLElement>("[data-reviewer-pill]");
  if (!pill) {
    openDetails();
    pill = document.querySelector<HTMLElement>("[data-reviewer-pill]");
  }
  if (!pill) throw new Error("no reviewer pill rendered");
  fireEvent.focus(pill);
  return document.querySelector("[data-reviewer-popover]")?.textContent ?? null;
};

/** A session whose PR carries the given state/draftness, for the status chip. */
const sessionWith = (state: PrGithubState, isDraft = false): ReturnType<typeof makeSession> =>
  makeSession({ pr: { ...makeSession().pr, state, isDraft } });

describe("Toolbar — checks chip and review pill", () => {
  beforeEach(() => resetUi());

  it("falls back to the session's own checks/review before the poller's GET checks lands", () => {
    const { container } = renderWithData(<Toolbar />, {
      session: makeSession({
        viewerLogin: "octouser",
        pr: {
          ...makeSession().pr,
          checks: makeChecksRollup({
            overall: "failure",
            checks: [
              makeCheckStatus({
                name: "build",
                status: "COMPLETED",
                conclusion: "FAILURE",
                url: "https://x/runs/1",
              }),
            ],
          }),
          review: makeReviewState({
            decision: "approved",
            approvedBy: ["alice"],
            reviewers: [makeReviewer({ login: "alice", state: "APPROVED" })],
          }),
        },
      }),
    });
    const capsuleChecks = container.querySelector("[data-capsule-meta] [data-checks-chip]");
    expect(iconText(capsuleChecks!)).toBe("[circle-x]1");
    expect(capsuleChecks?.getAttribute("data-status")).toBe("failure");
    openDetails();
    const detailsChecks = document.querySelector("[data-details-popover] [data-checks-chip]");
    expect(detailsChecks?.getAttribute("data-status")).toBe("failure");
    const detailsPill = document.querySelector("[data-details-popover] [data-reviewer-pill]");
    expect(iconText(detailsPill!)).toBe("[check]approved by alice");
    expect(reviewerPopoverText(container)).toContain("alice");
  });

  it("prefers the poller-backed GET checks response once it lands, over the session's own snapshot", () => {
    const { container } = renderWithData(<Toolbar />, {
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
            makeCheckStatus({
              name: "build",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              url: "https://x/runs/1",
            }),
          ],
        }),
        review: makeReviewState({
          decision: "requested",
          awaiting: ["bob"],
          reviewers: [makeReviewer({ login: "bob", state: "REQUESTED" })],
        }),
      }),
    });
    const capsuleChecks = container.querySelector("[data-capsule-meta] [data-checks-chip]");
    expect(iconText(capsuleChecks!)).toBe("[circle-check]1");
    expect(capsuleChecks?.getAttribute("data-status")).toBe("success");
    openDetails();
    const detailsChecks = document.querySelector("[data-details-popover] [data-checks-chip]");
    expect(detailsChecks?.getAttribute("data-status")).toBe("success");
    const detailsPill = document.querySelector("[data-details-popover] [data-reviewer-pill]");
    expect(iconText(detailsPill!)).toBe("[circle-dashed]review requested from bob");
    const popover = reviewerPopoverText(container);
    expect(popover).toContain("bob");
    expect(popover).not.toContain("alice");
  });

  it("renders checks-chip-running on both capsule and details chips when checks are running", () => {
    const { container } = renderWithData(<Toolbar />, {
      session: makeSession({
        pr: {
          ...makeSession().pr,
          checks: makeChecksRollup({
            overall: "running",
            checks: [
              makeCheckStatus({
                name: "test",
                status: "IN_PROGRESS",
                conclusion: null,
                url: "https://x/runs/2",
              }),
            ],
          }),
        },
      }),
    });
    const capsuleChecks = container.querySelector("[data-capsule-meta] [data-checks-chip]");
    expect(capsuleChecks?.getAttribute("data-status")).toBe("running");
    openDetails();
    const detailsChecks = document.querySelector("[data-details-popover] [data-checks-chip]");
    expect(detailsChecks?.getAttribute("data-status")).toBe("running");
  });

  it("renders no checks chip when there are no checks, but still a reviewer pill", () => {
    const { container } = renderWithData(<Toolbar />);
    expect(container.querySelector("[data-checks-chip]")).toBeNull();
    openDetails();
    expect(document.querySelector("[data-reviewer-pill]")!.textContent).toBe("No reviewers");
  });

  it("still says 'Add reviewer' when the viewer IS known and the PR is open, for contrast", () => {
    renderWithData(<Toolbar />, {
      session: makeSession({ viewerLogin: "octouser" }),
    });
    openDetails();
    expect(document.querySelector("[data-reviewer-pill]")!.textContent).toBe("Add reviewer");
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
    renderWithData(<Toolbar />, { session });
    openDetails();
    const reviewerPill = document.querySelector<HTMLElement>("[data-reviewer-pill]")!;
    fireEvent.focus(reviewerPill);
    const reviewerPopover = document.querySelector("[data-reviewer-popover]")!;
    expect(reviewerPopover.textContent).toContain("alice");
    expect(reviewerPopover.querySelector('[data-reviewer-action="rerequest"]')).toBeNull();
    expect(reviewerPopover.querySelector("[data-person-picker-input]")).toBeNull();

    const assigneePill = document.querySelector<HTMLElement>("[data-assignee-pill]")!;
    fireEvent.focus(assigneePill);
    const assigneePopover = document.querySelector("[data-assignee-popover]")!;
    expect(assigneePopover.textContent).toContain("bob");
    expect(assigneePopover.querySelector('[data-reviewer-action="remove"]')).toBeNull();
    expect(assigneePopover.querySelector("[data-person-picker-input]")).toBeNull();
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
    renderWithData(<Toolbar />, { session });
    openDetails();
    const reviewerPill = document.querySelector<HTMLElement>("[data-reviewer-pill]")!;
    fireEvent.focus(reviewerPill);
    const reviewerPopover = document.querySelector("[data-reviewer-popover]")!;
    expect(reviewerPopover.querySelector('[data-reviewer-action="rerequest"]')).toBeNull();
    expect(reviewerPopover.querySelector("[data-person-picker-input]")).toBeNull();
  });

  for (const [off, lockedPopover, openPopover] of [
    ["reviewRequests", "reviewer", "assignee"],
    ["assignees", "assignee", "reviewer"],
  ] as const) {
    it(`locks ${lockedPopover} management where the provider does not serve ${off}, and only it`, () => {
      const session = makeSession({
        viewerLogin: "octouser",
        capabilities: capabilitiesWithout(off),
        pr: {
          ...makeSession().pr,
          state: "OPEN",
          review: makeReviewState({
            decision: "approved",
            approvedBy: ["alice"],
            reviewers: [makeReviewer({ login: "alice", state: "APPROVED" })],
          }),
          assignees: [{ login: "bob" }],
        },
      });
      renderWithData(<Toolbar />, { session });
      openDetails();
      const pickerIn = (kind: string): Element | null => {
        fireEvent.focus(document.querySelector<HTMLElement>(`[data-${kind}-pill]`)!);
        return document.querySelector(`[data-${kind}-popover] [data-person-picker-input]`);
      };
      expect(pickerIn(lockedPopover)).toBeNull();
      expect(pickerIn(openPopover)).not.toBeNull();
    });
  }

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
    renderWithData(<Toolbar />, { session });
    openDetails();
    const reviewerPill = document.querySelector<HTMLElement>("[data-reviewer-pill]")!;
    fireEvent.focus(reviewerPill);
    const reviewerPopover = document.querySelector("[data-reviewer-popover]")!;
    expect(reviewerPopover.querySelector('[data-reviewer-action="rerequest"]')).toBeTruthy();
    expect(reviewerPopover.querySelector("[data-person-picker-input]")).toBeTruthy();
  });

  it("excludes the PR author from the reviewer typeahead", () => {
    const session = makeSession({
      viewerLogin: "octouser",
      pr: { ...makeSession().pr, author: "octocat", review: makeReviewState({ reviewers: [] }) },
    });
    renderWithData(<Toolbar />, {
      session,
      mentionable: {
        users: [
          { login: "octocat", name: "The Author" },
          { login: "dana", name: "Dana" },
        ],
      },
    });
    openDetails();
    const reviewerPill = document.querySelector<HTMLElement>("[data-reviewer-pill]")!;
    fireEvent.focus(reviewerPill);
    const reviewerPopover = document.querySelector("[data-reviewer-popover]")!;
    const input = reviewerPopover.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
    fireEvent.focus(input);
    const logins = [...document.body.querySelectorAll("[data-person-picker-login]")].map(
      (el) => el.textContent,
    );
    expect(logins).toEqual(["@dana"]);
  });
});

describe("Toolbar — PR status chip", () => {
  beforeEach(() => resetUi());

  it.each([
    ["OPEN", false, "open"],
    ["MERGED", false, "merged"],
    ["CLOSED", false, "closed"],
    ["OPEN", true, "draft"],
    ["MERGED", true, "merged"],
  ] as const)("renders %s (draft: %s) as a '%s' chip", (state, isDraft, label) => {
    const { container } = renderWithData(<Toolbar />, { session: sessionWith(state, isDraft) });
    const chip = container.querySelector("[data-pr-state-chip]");
    expect(chip?.textContent).toBe(label);
    expect(chip?.getAttribute("data-pr-state")).toBe(label);
  });

  it("has no separate draft chip — draftness lives in the status chip", () => {
    const { container } = renderWithData(<Toolbar />, { session: sessionWith("OPEN", true) });
    expect(container.querySelectorAll("[data-pr-state-chip]")).toHaveLength(1);
    expect(screen.getByText("draft").hasAttribute("data-pr-state-chip")).toBe(true);
  });

  it("prefers the poller-refreshed state, so a merge while viewing flips the chip", () => {
    const { container } = renderWithData(<Toolbar />, {
      session: sessionWith("OPEN"),
      checks: makeChecksPayload({ prState: "MERGED", isDraft: false }),
    });
    expect(container.querySelector("[data-pr-state-chip]")?.textContent).toBe("merged");
  });

  it("falls back to the session's state while the poller has never reported one", () => {
    const { container } = renderWithData(<Toolbar />, {
      session: sessionWith("CLOSED"),
      checks: makeChecksPayload({}),
    });
    expect(container.querySelector("[data-pr-state-chip]")?.textContent).toBe("closed");
  });

  it("clicking Refresh flips a stale chip to the rebuilt session's state immediately", async () => {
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
      appQueryClient.setQueryData(checksKey(fixtureRef), makeChecksPayload({ prState: "OPEN" }));
      const { container } = render(
        <QueryClientProvider client={appQueryClient}>
          <Toolbar />
        </QueryClientProvider>,
      );
      expect(container.querySelector("[data-pr-state-chip]")?.textContent).toBe("open");
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() =>
        expect(container.querySelector("[data-pr-state-chip]")?.textContent).toBe("merged"),
      );
    } finally {
      vi.unstubAllGlobals();
      appQueryClient.clear();
    }
  });
});

const hoverTooltipTextOf = (trigger: HTMLElement): string | null => {
  vi.useFakeTimers();
  fireEvent.mouseEnter(trigger);
  act(() => {
    vi.advanceTimersByTime(400);
  });
  const tooltip = screen.queryByRole("tooltip");
  return tooltip?.textContent ?? null;
};

describe("Toolbar — status chip tooltip (#9)", () => {
  beforeEach(() => resetUi());
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows who merged, into what, and when, with the commit oid linked", () => {
    const { container } = renderWithData(<Toolbar />, {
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
    const chip = container.querySelector<HTMLElement>("[data-pr-state-chip]")!;
    const text = hoverTooltipTextOf(chip);
    expect(text).toContain("Merged by octocat into main");
    const link = screen.getByRole("link", { name: "66fbcf3" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/octo/purr/commit/66fbcf378682285ca51c75a55563974792db53cf",
    );
  });

  it("shows the stack's trunk, not the layer's own base, for a merged stacked PR", () => {
    resetUi({
      identities: {
        L1: {
          title: "Add widgets",
          stack: {
            key: "S131",
            number: 131,
            size: 25,
            position: 23,
            baseRefName: "main",
            layers: [],
          },
          asOf: new Date().toISOString(),
        },
      },
    });
    const { container } = renderWithData(<Toolbar />, {
      session: makeSession({
        pr: {
          ...makeSession().pr,
          state: "MERGED",
          lifecycle: makeLifecycle({
            merged: {
              by: "octocat",
              at: "2026-08-31T17:46:38Z",
              commitOid: "66fbcf378682285ca51c75a55563974792db53cf",
              into: "layer-1",
            },
          }),
        },
      }),
    });
    const chip = container.querySelector<HTMLElement>("[data-pr-state-chip]")!;
    const text = hoverTooltipTextOf(chip);
    expect(text).toContain("Merged by octocat into main");
    expect(text).not.toContain("into layer-1");
  });

  it("shows a bare 'Closed' tooltip for a PR closed without merging", () => {
    const { container } = renderWithData(<Toolbar />, {
      session: makeSession({
        pr: {
          ...makeSession().pr,
          state: "CLOSED",
          lifecycle: makeLifecycle({ closedAt: "2026-08-31T18:00:00Z" }),
        },
      }),
    });
    const chip = container.querySelector<HTMLElement>("[data-pr-state-chip]")!;
    expect(hoverTooltipTextOf(chip)).toContain("Closed");
  });

  it("shows no tooltip for an open or draft PR", () => {
    const { container } = renderWithData(<Toolbar />, { session: sessionWith("OPEN") });
    const chip = container.querySelector<HTMLElement>("[data-pr-state-chip]")!;
    expect(hoverTooltipTextOf(chip)).toBeNull();
  });

  it("the merged-by chip is keyboard-focusable, and focus opens the tooltip (F8)", () => {
    const { container } = renderWithData(<Toolbar />, {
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
    const chip = container.querySelector<HTMLElement>("[data-pr-state-chip]")!;
    expect(chip.getAttribute("tabindex")).toBe("0");
    fireEvent.focus(chip);
    expect(screen.getByRole("tooltip").textContent).toContain("Merged by octocat into main");
  });
});

describe("Toolbar — court chip held until the review payload loads (F4)", () => {
  beforeEach(() => resetUi());

  it("renders no court chip before useReview resolves, then the real verdict once it does", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession({ viewerLogin: "octouser" }));
    client.setQueryData(statusKey(fixtureRef), unchangedStatus);

    render(
      <QueryClientProvider client={client}>
        <PrRevisionProvider>
          <OpenTabRevisionsProvider>
            <Toolbar />
          </OpenTabRevisionsProvider>
        </PrRevisionProvider>
      </QueryClientProvider>,
    );
    openDetails();
    expect(document.querySelector("[data-court-chip]")).toBeNull();

    client.setQueryData(
      reviewKey(fixtureRef),
      makeReview({ threads: [makeThread({ comments: [makeComment({ author: "alice" })] })] }),
    );

    await waitFor(() => expect(document.querySelector("[data-court-chip]")).toBeTruthy());
  });
});

describe("Toolbar — court counts every identity (spec §4)", () => {
  beforeEach(() => resetUi());

  it("the header and the details court read the set; the reviewers pill keeps the tab's own login", () => {
    // The tab acts as octouser; the review is requested from hubot, another of your identities.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(authKey(), makeAuth({ login: "octouser", you: ["octouser", "hubot"] }));
    const session = makeSession({
      viewerLogin: "octouser",
      pr: {
        ...makeSession().pr,
        author: "alice",
        review: makeReviewState({
          decision: "requested",
          awaiting: ["hubot"],
          reviewers: [makeReviewer({ login: "hubot", state: "REQUESTED" })],
        }),
      },
    });
    renderWithData(<Toolbar />, { session, client });
    const capsuleCourt = document.querySelector("[data-capsule-meta] [data-court-chip]");
    expect(capsuleCourt?.textContent).toBe("your court");
    expect(capsuleCourt?.getAttribute("data-yours")).toBe("true");
    const dialog = openDetails();
    expect(dialog.querySelector("[data-court-chip]")?.textContent).toBe("your court");
    // One identity cannot answer for another: the pill names hubot, not "you".
    expect(dialog.textContent).toContain("hubot");
    expect(dialog.textContent).not.toContain("(you)");
  });
});

describe("headMoved toast", () => {
  const otherRef: PrRefPayload = testRef(3, { repoPath: "octo/widgets" });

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
        <PrRevisionProvider>
          <OpenTabRevisionsProvider>
            <Toolbar />
          </OpenTabRevisionsProvider>
        </PrRevisionProvider>
      </QueryClientProvider>,
    );

    expect(useUi.getState().toast?.message).toBe("New commits on this PR — refresh");
    act(() => useUi.setState({ toast: null }));

    act(() => useUi.setState({ pr: otherRef }));
    expect(useUi.getState().toast).toBeNull();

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
        <PrRevisionProvider>
          <OpenTabRevisionsProvider>
            <Toolbar />
          </OpenTabRevisionsProvider>
        </PrRevisionProvider>
      </QueryClientProvider>,
    );
    expect(useUi.getState().toast?.message).toBe("New commits on this PR — refresh");
    act(() => useUi.setState({ toast: null }));

    act(() => {
      client.setQueryData(statusKey(fixtureRef), unchangedStatus);
    });

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Refresh" }).querySelector("[data-refresh-dot]"),
      ).toBeNull();
    });
    expect(tooltipTextOf(screen.getByRole("button", { name: "Refresh" }))).toBe("Re-fetch the PR");
    expect(useUi.getState().toast).toBeNull();

    act(() => {
      client.setQueryData(
        statusKey(fixtureRef),
        makeStatus({ changed: true, headMoved: true, updatedAt: "t2" }),
      );
    });
    await waitFor(() => {
      expect(useUi.getState().toast?.message).toBe("New commits on this PR — refresh");
    });
  });

  it("toasts a retarget message when only the base moved", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(
      statusKey(fixtureRef),
      makeStatus({ changed: true, headMoved: false, baseMoved: true, updatedAt: "t1" }),
    );

    render(
      <QueryClientProvider client={client}>
        <PrRevisionProvider>
          <OpenTabRevisionsProvider>
            <Toolbar />
          </OpenTabRevisionsProvider>
        </PrRevisionProvider>
      </QueryClientProvider>,
    );

    expect(useUi.getState().toast?.message).toBe("PR retargeted — refresh");
  });

  it("suppresses the upstream headMoved toast while Purr's own Update branch is in flight, and notifies only if drift remains afterward", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(statusKey(fixtureRef), unchangedStatus);

    let finishUpdate!: () => void;
    const inflight = runExclusive(
      updateBranchKey(fixtureRef),
      () =>
        new Promise<void>((resolve) => {
          finishUpdate = resolve;
        }),
    );

    render(
      <QueryClientProvider client={client}>
        <PrRevisionProvider>
          <OpenTabRevisionsProvider>
            <Toolbar />
          </OpenTabRevisionsProvider>
        </PrRevisionProvider>
      </QueryClientProvider>,
    );

    act(() => {
      client.setQueryData(
        statusKey(fixtureRef),
        makeStatus({ changed: true, headMoved: true, updatedAt: "t-own-update" }),
      );
    });
    expect(useUi.getState().toast).toBeNull();

    // If the session refresh cleared `headMoved` before `updateBranch` settled,
    // no stale toast ever appears.
    act(() => {
      client.setQueryData(statusKey(fixtureRef), unchangedStatus);
      finishUpdate();
    });
    await inflight;
    expect(useUi.getState().toast).toBeNull();

    // Conversely, if a second update fails to clear `headMoved`, the residual
    // drift still notifies as soon as `updateBranch` finishes.
    let finishSecond!: () => void;
    const second = runExclusive(
      updateBranchKey(fixtureRef),
      () =>
        new Promise<void>((resolve) => {
          finishSecond = resolve;
        }),
    );
    act(() => {
      client.setQueryData(
        statusKey(fixtureRef),
        makeStatus({ changed: true, headMoved: true, updatedAt: "t-residual" }),
      );
    });
    expect(useUi.getState().toast).toBeNull();

    await act(async () => {
      finishSecond();
      await second;
    });
    await waitFor(() => {
      expect(useUi.getState().toast?.message).toBe("New commits on this PR — refresh");
    });
  });
});

describe("Toolbar no longer has a History button", () => {
  beforeEach(() => resetUi());

  it("has no History button — it moved to ContentHead, next to Folder view", () => {
    resetUi({ path: "src/widget.ts" });
    renderWithData(<Toolbar />);
    expect(screen.queryByRole("button", { name: "History" })).toBeNull();
  });
});

describe("Toolbar title ellipsis + the settings slot", () => {
  beforeEach(() => resetUi());

  it("hovering/focusing an actually-truncated title reveals the full title in a rich tooltip", () => {
    withTruncatedElements(() => {
      renderWithData(<Toolbar />);
      const link = screen.getByRole("link", { name: /#7.*Add widgets/ });
      expect(tooltipTextOf(link)).toBe("Add widgets");
    });
  });

  it("renders no tooltip at all on a title that isn't actually truncated", () => {
    renderWithData(<Toolbar />);
    const link = screen.getByRole("link", { name: /#7.*Add widgets/ });
    fireEvent.focus(link);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.blur(link);
  });

  it("renders ghost toolbar buttons in HeaderSettingsSlot", () => {
    const { container } = renderWithData(<Toolbar />);
    const slot = container.querySelector<HTMLElement>("[data-header-settings-slot]");
    expect(slot).toBeTruthy();
    expect(within(slot!).queryByRole("group")).toBeNull();
    const help = within(slot!).getByRole("button", { name: "Keyboard shortcuts" });
    const gear = within(slot!).getByRole("button", { name: "Settings" });
    expect(help).toBeTruthy();
    expect(gear).toBeTruthy();
    fireEvent.click(gear);
    expect(useUi.getState().activeModal).toBe("settings");
  });
});

describe("Toolbar trailing controls — Search, Refresh, Inspector, Settings", () => {
  beforeEach(() => resetUi());

  it.each([
    ["Search", "Search the PR diff or repo (s)"],
    ["Refresh", "Re-fetch the PR"],
  ])("the %s button has an aria-label and a tooltip explaining it", (name, tooltip) => {
    renderWithData(<Toolbar />);
    const button = screen.getByRole("button", { name });
    expect(button.getAttribute("aria-label")).toBe(name);
    expect(tooltipTextOf(button)).toBe(tooltip);
  });

  it("Inspector button reflects conversationOpen state and toggles it on click", () => {
    renderWithData(<Toolbar />);
    const inspectorBtn = screen.getByRole("button", { name: "Conversation" });
    expect(inspectorBtn.hasAttribute("data-toggle")).toBe(true);
    expect(inspectorBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(inspectorBtn);
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(screen.getByRole("button", { name: "Conversation" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("keeps the refresh dot on the Refresh button when updated", () => {
    renderWithData(<Toolbar />, {
      status: makeStatus({ changed: true, headMoved: true }),
    });
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
  });
});

describe("Toolbar leading — sidebar toggle and browse", () => {
  beforeEach(() => resetUi());

  it("toggles ui.sidebarOpen when clicking the sidebar button", () => {
    renderWithData(<Toolbar />);
    const sidebarBtn = screen.getByRole("button", { name: "Hide sidebar" });
    expect(sidebarBtn.getAttribute("aria-pressed")).toBe("true");
    expect(useUi.getState().sidebarOpen).toBe(true);

    fireEvent.click(sidebarBtn);
    expect(useUi.getState().sidebarOpen).toBe(false);
    expect(screen.getByRole("button", { name: "Show sidebar" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  it("clicking Browse shows the landing page", () => {
    resetUi({ pr: fixtureRef });
    renderWithData(<Toolbar />);
    const browseBtn = screen.getByRole("button", { name: "Browse" });
    fireEvent.click(browseBtn);
    expect(useUi.getState().pr).toBeNull();
  });

  it("clicking Unified or Split view updates the view mode", () => {
    renderWithData(<Toolbar />);
    const splitBtn = screen.getByRole("button", { name: "Split view" });
    fireEvent.click(splitBtn);
    expect(useUi.getState().view).toBe("split");

    const unifiedBtn = screen.getByRole("button", { name: "Unified view" });
    fireEvent.click(unifiedBtn);
    expect(useUi.getState().view).toBe("unified");
  });
});

describe("Toolbar loading state", () => {
  beforeEach(() => resetUi());

  it("renders #—, spinner, and Loading… when session has no PR", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(connectivityKey, onlineConnectivity);
    render(
      <QueryClientProvider client={client}>
        <PrRevisionProvider>
          <OpenTabRevisionsProvider>
            <Toolbar />
          </OpenTabRevisionsProvider>
        </PrRevisionProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText("#—")).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Loading…");
  });
});

describe("Toolbar — activity capsule summary and stable PR details", () => {
  beforeEach(() => resetUi());

  it("always presents compact summary and permanent PR details trigger at all widths", () => {
    renderWithData(<Toolbar />);
    expect(screen.getByRole("button", { name: "PR details" })).toBeTruthy();
    expect(screen.getByText("#7")).toBeTruthy();
    expect(screen.getByText("Add widgets")).toBeTruthy();
    expect(document.querySelector("[data-capsule] [data-hover-user]")?.textContent).toBe("octocat");
    expect(document.querySelector("[data-capsule-meta] [data-court-chip]")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
  });

  it("opens complete PR details popover on click and dismisses on Escape", () => {
    renderWithData(<Toolbar />);
    const trigger = screen.getByRole("button", { name: "PR details" });
    expect(screen.queryByRole("dialog", { name: "PR details" })).toBeNull();

    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "PR details" });
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("octocat");
    expect(iconText(dialog)).toMatch(/widgets.*\[arrow-right\] main/);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "PR details" })).toBeNull();
  });

  it("renders compact offline warning in the toolbar capsule when offline, and reports reconnect error info on sync failure", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const offlinePayload = {
      online: false,
      since: "2026-09-01T00:00:00Z",
      outboxCount: 2,
      lastSync: null,
    };
    renderWithData(<Toolbar />, { client, connectivity: offlinePayload });
    const capsuleWarning = document.querySelector("[data-capsule-meta] [data-offline-chip]")!;
    expect(capsuleWarning).toBeTruthy();
    expect(capsuleWarning.textContent).toContain("Offline");
    expect(capsuleWarning.textContent).toContain("2 pending");

    // Details popover has NO offline row
    const detailsBtn = screen.getByRole("button", { name: "PR details" });
    fireEvent.click(detailsBtn);
    const dialog = screen.getByRole("dialog", { name: "PR details" });
    expect(dialog.querySelector("[data-details-grid]")?.textContent).not.toContain("Offline");
    expect(dialog.querySelector("[data-details-grid]")?.textContent).not.toContain("Connectivity");

    // Reconnect with failed sync toasts reconnect error info
    await act(async () => {
      client.setQueryData(connectivityKey, {
        online: true,
        since: "2026-09-01T00:00:00Z",
        outboxCount: 0,
        lastSync: { at: "2026-09-01T00:00:00Z", synced: 1, failed: 3 },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(useUi.getState().toast?.message).toBe(
      "Couldn't sync 3 comments — kept locally (1 synced)",
    );
  });

  it("shows no offline chip on a tab whose session says no connection reaches its change", () => {
    const offlinePayload = {
      online: false,
      since: "2026-09-01T00:00:00Z",
      outboxCount: 0,
      lastSync: null,
    };
    renderWithData(<Toolbar />, {
      session: makeSession({ connection: null }),
      connectivity: offlinePayload,
    });
    expect(screen.getByRole("button", { name: "PR details" })).toBeTruthy();
    expect(document.querySelector("[data-offline-chip]")).toBeNull();
  });

  it("open details → open picker → details still open; Escape closes picker first", async () => {
    resetDismissStackForTests();
    renderWithData(<Toolbar />, {
      session: makeSession({ viewerLogin: "octouser" }),
      mentionable: {
        users: [{ login: "dana", name: "Dana" }],
      },
    });
    openDetails();
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();

    const reviewerPill = document.querySelector<HTMLElement>(
      "[data-details-popover] [data-reviewer-pill]",
    )!;
    fireEvent.focus(reviewerPill);
    const input = document.querySelector<HTMLInputElement>(
      "[data-reviewer-popover] [data-person-picker-input]",
    )!;
    expect(input).toBeTruthy();

    fireEvent.pointerDown(input);
    fireEvent.focus(input);
    await act(async () => {
      input.focus();
      await Promise.resolve();
    });
    expect(document.querySelector("[data-reviewer-popover]")).toBeTruthy();
    expect(document.querySelector("[data-person-picker-list]")).toBeTruthy();
    // Parent details popover is STILL open
    expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();

    // First Escape closes candidate list
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.querySelector("[data-person-picker-list]")).toBeNull();
    // Details still open
    expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();

    // Second Escape closes reviewer popover
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector("[data-reviewer-popover]")).toBeNull();
    // Details still open
    expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();

    // Third Escape closes details popover
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "PR details" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "PR details" }));
  });
});

describe("Toolbar in Browse mode", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [], lastReviewRef: null }));

  it("renders the Browse heading, visible finder trigger pill with shortcut badge, and settings in Browse mode", () => {
    renderWithData(<Toolbar />);
    expect(screen.getByRole("heading", { name: "Browse" })).toBeTruthy();
    const trigger = screen.getByRole("button", { name: "Open a pull request" });
    expect(trigger).toBeTruthy();
    expect(trigger.textContent).toContain("Open PR or > command…");
    expect(trigger.querySelector("kbd")?.textContent).toBe(shortcutText("global.finder"));
    expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open pull requests: 0 open" })).toBeTruthy();

    fireEvent.click(trigger);
    expect(useUi.getState().activeModal).toBe("selector");
    expect(useUi.getState().selectorInitialQuery).toBe("");
  });

  it("renders the shortcut badge on the Commit toolbar finder trigger and opens the selector on click", () => {
    resetUi({
      pr: null,
      tabs: [],
      activeCommit: {
        repoPath: "octo/purr",
        oid: "abcdef1234567890abcdef1234567890abcdef12",
        tab: "tab-1",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 404, ok: false, json: async () => ({}) }),
    );
    try {
      renderWithData(<Toolbar />);
      const trigger = screen.getByRole("button", { name: "Open a pull request" });
      expect(trigger.querySelector("kbd")?.textContent).toBe(shortcutText("global.finder"));
      fireEvent.click(trigger);
      expect(useUi.getState().activeModal).toBe("selector");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("omits all review-only controls in Browse mode", () => {
    renderWithData(<Toolbar />);
    // No review controls
    expect(screen.queryByRole("button", { name: /sidebar/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Browse" })).toBeNull(); // Browse action only in review
    expect(screen.queryByRole("group", { name: "View mode" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /inspector/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /submit review/i })).toBeNull();
    expect(screen.queryByText(/loading…/i)).toBeNull();
    expect(screen.queryByText("#—")).toBeNull();
  });

  it("renders Return to review button when a valid returnTarget exists, with full identity in accessible name", () => {
    resetUi({
      pr: null,
      tabs: [fixtureRef],
      lastReviewRef: fixtureRef,
      identities: { L1: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" } },
    });
    renderWithData(<Toolbar />);
    const returnBtn = screen.getByRole("button", {
      name: "Return to review: octo/purr#7 — Add widgets",
    });
    expect(returnBtn).toBeTruthy();
    expect(returnBtn.textContent).toContain("Return to review");

    fireEvent.click(returnBtn);
    expect(useUi.getState().pr).toEqual(fixtureRef);
  });

  it("hides Return to review button when lastReviewRef is null or no longer in tabs", () => {
    resetUi({ pr: null, tabs: [fixtureRef], lastReviewRef: null });
    renderWithData(<Toolbar />);
    expect(screen.queryByRole("button", { name: /return to review/i })).toBeNull();

    // lastReviewRef closed/not in tabs
    resetUi({
      pr: null,
      tabs: [testRef(1, { repoPath: "octo/other", locator: "L-other-1" })],
      lastReviewRef: fixtureRef,
    });
    renderWithData(<Toolbar />);
    expect(screen.queryByRole("button", { name: /return to review/i })).toBeNull();
  });

  it("renders the review toolbar (not browse mode) when a PR is active but session is loading", () => {
    resetUi({ pr: fixtureRef, tabs: [fixtureRef] });
    // Empty session query data simulates loading
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <PrRevisionProvider>
          <OpenTabRevisionsProvider>
            <Toolbar />
          </OpenTabRevisionsProvider>
        </PrRevisionProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("heading", { name: "Browse" })).toBeNull();
    expect(screen.getByText("#—")).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.getByRole("button", { name: /sidebar/i })).toBeTruthy();
    // In loading state without session/summary, never show a broken/placeholder progress control
    expect(screen.queryByRole("button", { name: /files reviewed/i })).toBeNull();
  });
});

describe("always-visible files-reviewed progress", () => {
  beforeEach(() => resetUi());

  it("renders files-reviewed progress (visual bar + label + cycle control) inside the toolbar capsule", () => {
    renderWithData(<Toolbar />);
    const progressBtn = screen.getByRole("button", { name: /Files reviewed at head/ });
    expect(progressBtn).toBeTruthy();
    expect(progressBtn.textContent).toBe("1 / 2");

    const bar = progressBtn.querySelector("[data-progress-bar]");
    expect(bar).toBeTruthy();
    const fill = bar!.querySelector("span");
    expect(fill).toBeTruthy();
    expect(fill!.style.width).toBe("50%");

    // Cycle mode from files to size
    fireEvent.click(progressBtn);
    expect(useUi.getState().progressMode).toBe("size");

    // Verify the button label updated to percentage and bar remains
    const sizeBtn = screen.getByRole("button", { name: /Share of all changed code reviewed/ });
    expect(sizeBtn).toBeTruthy();
    expect(sizeBtn.querySelector("[data-progress-bar] span")).toBeTruthy();

    // Cycle mode from size to size-excl-generated
    fireEvent.click(sizeBtn);
    expect(useUi.getState().progressMode).toBe("size-excl-generated");
    const exclBtn = screen.getByRole("button", {
      name: /Share of human-written changed code reviewed/,
    });
    expect(exclBtn).toBeTruthy();
    expect(exclBtn.querySelector("[data-progress-bar] span")).toBeTruthy();

    // Cycle back to files
    fireEvent.click(exclBtn);
    expect(useUi.getState().progressMode).toBe("files");
  });

  it("renders the PR details chevron trigger inside the capsule with data-details-trigger", () => {
    renderWithData(<Toolbar />);
    const detailsBtn = screen.getByRole("button", { name: "PR details" });
    expect(detailsBtn).toBeTruthy();
    expect(detailsBtn.hasAttribute("data-details-trigger")).toBe(true);

    const capsule = detailsBtn.closest("[data-capsule]")!;
    expect(capsule).toBeTruthy();
    expect(detailsBtn.closest("[data-capsule-meta]")).toBeNull();

    // Details trigger is the first focusable inside the capsule
    const firstFocusable = capsule.querySelector("button, a[href], [tabindex]");
    expect(firstFocusable).toBe(detailsBtn);

    // Details trigger precedes the state chip and the title
    const stateChip = capsule.querySelector("[data-pr-state-chip]")!;
    const titleLink = capsule.querySelector("[data-pr-title]")!;
    expect(
      detailsBtn.compareDocumentPosition(stateChip) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      detailsBtn.compareDocumentPosition(titleLink) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("all summary items are in the DOM regardless of width (removal is CSS-only)", () => {
    renderWithData(<Toolbar />, {
      session: makeSession({
        pr: {
          ...makeSession().pr,
          checks: makeChecksRollup({
            overall: "success",
            checks: [
              makeCheckStatus({
                name: "build",
                status: "COMPLETED",
                conclusion: "SUCCESS",
                url: "https://x/runs/1",
              }),
            ],
          }),
        },
      }),
    });
    const capsule = document.querySelector("[data-capsule]")!;
    expect(capsule).toBeTruthy();
    expect(document.querySelector("[data-capsule] [data-hover-user]")?.textContent).toBe("octocat");
    expect(document.querySelector("[data-capsule] [data-pr-repo-muted]")).toBeTruthy();
    expect(document.querySelector("[data-capsule-meta] [data-court-chip]")).toBeTruthy();
    expect(document.querySelector("[data-capsule-meta] [data-churn-indicator]")).toBeTruthy();
    expect(document.querySelector("[data-capsule-meta] [data-checks-chip]")).toBeTruthy();
    expect(document.querySelector("[data-capsule-meta] [data-progress-group]")).toBeTruthy();
    expect(document.querySelector("[data-capsule] [data-details-trigger]")).toBeTruthy();
  });

  it("omits progress control in Browse mode rather than showing a placeholder", () => {
    resetUi({ pr: null, tabs: [], lastReviewRef: null });
    renderWithData(<Toolbar />);
    expect(screen.queryByRole("button", { name: /reviewed/i })).toBeNull();
    expect(screen.queryByText(/0 \/ 0/)).toBeNull();
  });
});

describe("Sessions dropdown in Toolbar", () => {
  const prA: PrRefPayload = testRef(7);
  const prB: PrRefPayload = testRef(3, { repoPath: "octo/widgets" });

  it("renders trigger with aria-label count in review mode and browse mode", () => {
    resetUi({ pr: prA, tabs: [prA, prB], sessionsMenuOpen: false });
    const { unmount } = renderWithData(<Toolbar />);
    expect(screen.getByRole("button", { name: "Open pull requests: 2 open" })).toBeTruthy();
    unmount();

    resetUi({ pr: null, tabs: [prA, prB], sessionsMenuOpen: false });
    renderWithData(<Toolbar />);
    const browseTrigger = screen.getByRole("button", {
      name: "Open pull requests: 2 open",
    });
    expect(browseTrigger).toBeTruthy();
    expect(browseTrigger.getAttribute("data-sessions-trigger")).toBe("browse");
  });

  it("places sessions trigger in [data-sessions-slot] outside [data-capsule] between [data-centre] and [data-trail] in both modes", () => {
    resetUi({ pr: prA, tabs: [prA, prB], sessionsMenuOpen: false });
    const { unmount } = renderWithData(<Toolbar />);
    const reviewTrigger = screen.getByRole("button", { name: "Open pull requests: 2 open" });
    expect(reviewTrigger.closest("[data-capsule]")).toBeNull();
    const reviewSlot = reviewTrigger.closest("[data-sessions-slot]")!;
    expect(reviewSlot).toBeTruthy();
    const centre = document.querySelector("[data-centre]")!;
    const trail = document.querySelector("[data-trail]")!;
    expect(
      centre.compareDocumentPosition(reviewSlot) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      reviewSlot.compareDocumentPosition(trail) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    unmount();

    resetUi({ pr: null, tabs: [prA, prB], sessionsMenuOpen: false });
    renderWithData(<Toolbar />);
    const browseTrigger = screen.getByRole("button", { name: "Open pull requests: 2 open" });
    expect(browseTrigger.getAttribute("data-sessions-trigger")).toBe("browse");
    const browseSlot = browseTrigger.closest("[data-sessions-slot]")!;
    expect(browseSlot).toBeTruthy();
    const browseLead = document.querySelector("[data-lead]")!;
    const browseTrail = document.querySelector("[data-trail]")!;
    expect(
      browseLead.compareDocumentPosition(browseSlot) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      browseSlot.compareDocumentPosition(browseTrail) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("opening sessions dropdown closes PR details and vice versa", async () => {
    resetUi({ pr: prA, tabs: [prA, prB], sessionsMenuOpen: false });
    renderWithData(<Toolbar />);

    const detailsBtn = screen.getByRole("button", { name: "PR details" });
    const sessionsBtn = screen.getByRole("button", { name: "Open pull requests: 2 open" });

    // Open PR details
    fireEvent.click(detailsBtn);
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();
    });
    expect(useUi.getState().sessionsMenuOpen).toBe(false);

    // Opening sessions closes PR details
    fireEvent.click(sessionsBtn);
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "PR details" })).toBeNull();
    });

    // Opening details closes sessions
    fireEvent.click(detailsBtn);
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: "Open pull requests" })).toBeNull();
    });
  });

  it("in commit inspection mode: renders Return to PR button, commit capsule, and returns to PR on click", async () => {
    resetUi({
      pr: null,
      tabs: [fixtureRef],
      lastReviewRef: fixtureRef,
      activeCommit: {
        repoPath: "octo/purr",
        oid: "abcdef1234567890abcdef1234567890abcdef12",
        tab: "tab-1",
      },
      commitTabs: [
        {
          repoPath: "octo/purr",
          oid: "abcdef1234567890abcdef1234567890abcdef12",
          tab: "tab-1",
        },
      ],
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: async () => ({
          repoPath: "octo/purr",
          oid: "abcdef1234567890abcdef1234567890abcdef12",
          short: "abcdef1",
          subject: "commit inspection test subject",
          body: "",
          author: "octocat",
          authorTime: "2026-09-10T00:00:00Z",
          parents: [],
          files: [],
          churn: {
            handwritten: { additions: 0, deletions: 0 },
            generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
            suffixes: [],
          },
        }),
      }),
    );

    renderWithData(<Toolbar />);

    const returnBtn = screen.getByRole("button", { name: `Return to PR #${fixtureRef.number}` });
    expect(returnBtn).toBeTruthy();

    await waitFor(() => expect(screen.getByText("commit inspection test subject")).toBeTruthy());
    expect(screen.getByText("@abcdef1")).toBeTruthy();

    fireEvent.click(returnBtn);
    expect(useUi.getState().activeCommit).toBeNull();
    expect(useUi.getState().pr).toEqual(fixtureRef);
  });

  it("marks Toolbar variants as deep Tauri drag regions ONLY on macOS desktop shell, and blocks drag on non-button pills/tracks", () => {
    try {
      // Browser / non-macOS desktop: no data-tauri-drag-region attributes anywhere
      document.documentElement.dataset.shell = "desktop";
      const { unmount: unmountLinux } = renderWithData(<Toolbar />);
      expect(
        screen.getByRole("banner", { name: "Toolbar" }).hasAttribute("data-tauri-drag-region"),
      ).toBe(false);
      unmountLinux();

      // macOS desktop shell: all 4 variants carry data-tauri-drag-region="deep"
      document.documentElement.dataset.platform = "macos";

      // 1. PR review mode
      const { unmount: unmountPr } = renderWithData(<Toolbar />);
      const prHeader = screen.getByRole("banner", { name: "Toolbar" });
      expect(prHeader.getAttribute("data-tauri-drag-region")).toBe("deep");
      expect(
        prHeader.querySelector("[data-capsule-meta]")!.getAttribute("data-tauri-drag-region"),
      ).toBe("false");
      expect(
        prHeader.querySelector("[data-pr-state-chip]")!.getAttribute("data-tauri-drag-region"),
      ).toBe("false");
      expect(
        prHeader.querySelector("[data-view-seg]")!.getAttribute("data-tauri-drag-region"),
      ).toBe("false");
      unmountPr();

      // 2. Browse mode
      resetUi({ pr: null });
      const { unmount: unmountBrowse } = renderWithData(<Toolbar />);
      expect(
        screen.getByRole("banner", { name: "Toolbar" }).getAttribute("data-tauri-drag-region"),
      ).toBe("deep");
      unmountBrowse();

      // 3. Commit inspection mode
      resetUi({
        pr: null,
        activeCommit: {
          repoPath: "octo/purr",
          oid: "abcdef1234567890abcdef1234567890abcdef12",
          tab: "tab-1",
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({ status: 404, ok: false, json: async () => ({}) }),
      );
      const { unmount: unmountCommit } = renderWithData(<Toolbar />);
      const commitHeader = screen.getByRole("banner", { name: "Toolbar" });
      expect(commitHeader.getAttribute("data-tauri-drag-region")).toBe("deep");
      expect(commitHeader.querySelector("[data-centre]")).toBeTruthy();
      expect(commitHeader.querySelector('[data-capsule-commit="true"]')).toBeTruthy();
      expect(
        commitHeader.querySelector("[data-view-seg]")!.getAttribute("data-tauri-drag-region"),
      ).toBe("false");
      unmountCommit();

      // 4. Signed-out mode
      resetUi({ pr: null });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(authKey(), {
        state: "signed-out",
        host: "github.com",
        appAvailable: true,
        legacyImportAvailable: false,
      });
      render(
        <QueryClientProvider client={client}>
          <Toolbar />
        </QueryClientProvider>,
      );
      expect(
        screen.getByRole("banner", { name: "Toolbar" }).getAttribute("data-tauri-drag-region"),
      ).toBe("deep");
    } finally {
      delete document.documentElement.dataset.shell;
      delete document.documentElement.dataset.platform;
    }
  });
});

describe("Toolbar style contracts (migrated from styles.test.ts)", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const toolbarSrc = readFileSync(join(here, "Toolbar.tsx"), "utf-8");
  const detailsSrc = readFileSync(join(here, "PrDetailsPopover.tsx"), "utf-8");

  it("shrinks the PR title with an ellipsis on one line at 13px semibold, keeping min-width: 96px and flex: 0 1 auto", () => {
    expect(toolbarSrc).toMatch(/prTitleClass\s*=\s*css\(\{[\s\S]*?minWidth:\s*"\[96px\]"/);
    expect(toolbarSrc).toMatch(/prTitleClass\s*=\s*css\(\{[\s\S]*?flex:\s*"\[0 1 auto\]"/);
    expect(toolbarSrc).toMatch(/prTitleClass\s*=\s*css\(\{[\s\S]*?fontSize:\s*"body"/);
    expect(toolbarSrc).toMatch(/prTitleClass\s*=\s*css\(\{[\s\S]*?fontWeight:\s*"semibold"/);
    expect(toolbarSrc).toMatch(/prTitleClass\s*=\s*css\(\{[\s\S]*?whiteSpace:\s*"nowrap"/);
    expect(toolbarSrc).toMatch(/prTitleClass\s*=\s*css\(\{[\s\S]*?textOverflow:\s*"ellipsis"/);
  });

  it("clips capsule content and uses concentric toolbar padding with sticky z-index", () => {
    expect(toolbarSrc).toMatch(/capsuleRecipe\s*=\s*cva\(\{[\s\S]*?overflow:\s*"hidden"/);
    expect(toolbarSrc).toMatch(
      /toolbarClass\s*=\s*css\(\{[\s\S]*?paddingInlineStart:\s*"toolbarStart"/,
    );
    expect(toolbarSrc).toMatch(
      /toolbarClass\s*=\s*css\(\{[\s\S]*?paddingInlineEnd:\s*"toolbarEnd"/,
    );
    expect(toolbarSrc).toMatch(/toolbarClass\s*=\s*css\(\{[\s\S]*?zIndex:\s*"sticky"/);
  });

  it("centers return button and left-aligns details trigger while right-aligning capsule meta", () => {
    expect(toolbarSrc).toMatch(/returnBtnClass\s*=\s*css\(\{[\s\S]*?justifyContent:\s*"center"/);
    expect(detailsSrc).toMatch(/detailsTriggerClass\s*=\s*css\(\{[\s\S]*?marginInlineStart:/);
    expect(detailsSrc).not.toMatch(
      /detailsTriggerClass\s*=\s*css\(\{[\s\S]*?marginInlineStart:\s*"auto"/,
    );
    expect(toolbarSrc).toMatch(/capsuleMetaClass\s*=\s*css\(\{[\s\S]*?marginInlineStart:\s*"auto"/);
    expect(toolbarSrc).not.toMatch(/capsuleMetaClass[\s\S]*?color:\s*"inherit"/);
  });

  it("styles progress bar as 40x5 rounded pill with green fill", () => {
    expect(toolbarSrc).toMatch(/progressBarClass\s*=\s*css\(\{[\s\S]*?width:\s*"\[40px\]"/);
    expect(toolbarSrc).toMatch(/progressBarClass\s*=\s*css\(\{[\s\S]*?height:\s*"\[5px\]"/);
    expect(toolbarSrc).toMatch(/progressBarClass\s*=\s*css\(\{[\s\S]*?borderRadius:\s*"full"/);
    expect(toolbarSrc).toMatch(/progressBarClass\s*=\s*css\(\{[\s\S]*?background:\s*"green"/);
  });

  it("defines container-type inline-size on centre, tightens capsule spacing below 760px, and enforces ordered removal a > r > c", () => {
    expect(toolbarSrc).toMatch(/centreClass\s*=\s*css\(\{[\s\S]*?containerType:\s*"inline-size"/);
    expect(toolbarSrc).toMatch(/centreClass\s*=\s*css\(\{[\s\S]*?containerName:\s*"tb-centre"/);
    expect(toolbarSrc).toContain("@container tb-centre (max-width: 760px)");

    const authorThreshold = Number(
      /prAuthorClass[\s\S]*?@container tb-centre \(max-width:\s*(\d+)px\)/.exec(toolbarSrc)?.[1],
    );
    const repoThreshold = Number(
      /prRepoMutedClass[\s\S]*?@container tb-centre \(max-width:\s*(\d+)px\)/.exec(toolbarSrc)?.[1],
    );
    const courtThreshold = Number(
      /capsuleMetaClass[\s\S]*?@container tb-centre \(max-width:\s*(\d+)px\)/.exec(toolbarSrc)?.[1],
    );
    expect(authorThreshold).toBeGreaterThan(repoThreshold);
    expect(repoThreshold).toBeGreaterThan(courtThreshold);
  });
});

describe("Toolbar acting identity", () => {
  beforeEach(() => {
    resetUi();
    acting.login = null;
  });
  afterEach(() => {
    acting.login = null;
    acting.byPr = null;
  });

  it("Submit review as names the PR's identity", () => {
    acting.byPr = { [fixtureRef.number]: "work", [fixtureRef.number + 1]: "home" };
    resetUi({ pr: fixtureRef });
    renderWithData(<Toolbar />);
    const button = screen.getByRole("button", { name: "Review as @work" });
    expect(tooltipTextOf(button)).toContain("Submit review as @work");
  });

  it("names the identity on the Review button, with the full login in a tooltip", () => {
    acting.login = "jane";
    renderWithData(<Toolbar />);
    const button = screen.getByRole("button", { name: "Review as @jane" });
    expect(tooltipTextOf(button)).toContain("Submit review as @jane");
    expect(button.querySelector("[title]")).toBeNull();
  });

  it("is plain Review while signed out", () => {
    renderWithData(<Toolbar />);
    expect(screen.getByRole("button", { name: "Review" })).toBeTruthy();
    expect(screen.queryByText(/as @/)).toBeNull();
  });

  it("with one identity the toolbar shows no identity chip", () => {
    const uninstall = installPrScope();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const singleActing = {
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-1",
      previousRevision: null,
      notice: null,
      choices: [],
    };
    try {
      client.setQueryData(actingKey(fixtureRef), singleActing);
      appQueryClient.setQueryData(actingKey(fixtureRef), singleActing);
      const { container } = renderWithData(<Toolbar />, { client });
      expect(container.querySelector("[data-identity-chip]")).toBeNull();
      expect(container.querySelector("[data-identity-sep]")).toBeNull();
    } finally {
      uninstall();
      appQueryClient.clear();
    }
  });
});

it("the Search button opens and closes the tab's search", () => {
  resetUi({ pr: fixtureRef });
  renderWithData(<Toolbar />, { session: makeSession() });
  const button = screen.getByRole("button", { name: "Search" });
  expect(button.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(button);
  expect(button.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button);
  expect(button.getAttribute("aria-pressed")).toBe("false");
});
