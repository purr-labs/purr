import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PrChecksPayload, ReviewerStatusPayload } from "@purr/api-types";

import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import * as actions from "../actions.ts";
import { checksKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { ReviewerStrip } from "./ReviewerStrip.tsx";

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

const requestButton = (container: HTMLElement): HTMLButtonElement => {
  const button = container.querySelector<HTMLButtonElement>(".reviewer-request-btn");
  if (!button) throw new Error("no re-request button rendered");
  return button;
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

  it("renders nothing for an empty reviewer list", () => {
    const { container } = render(<ReviewerStrip reviewers={[]} />);
    expect(container.querySelector(".reviewer-strip")).toBeNull();
  });

  it("renders one chip per reviewer, with their login visible", () => {
    render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice" }), reviewer({ login: "bob" })]} />,
    );
    expect(screen.getByText(/alice/)).toBeTruthy();
    expect(screen.getByText(/bob/)).toBeTruthy();
  });

  // Focus opens the shared `<Tooltip>` primitive instantly (no hover-intent
  // delay), same convention as Header.test.tsx's `tooltipTextOf`.
  it("names the reviewer and their state in a tooltip on focus", () => {
    const { container } = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
    );
    fireEvent.focus(container.querySelector(".reviewer-chip-badge")!);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("@alice");
    expect(tooltip.textContent).toContain("approved");
  });

  it("marks a stale reviewer visually and notes it in the tooltip", () => {
    const { container } = render(
      <ReviewerStrip
        reviewers={[reviewer({ login: "alice", state: "CHANGES_REQUESTED", stale: true })]}
      />,
    );
    expect(container.querySelector(".reviewer-chip-stale")).toBeTruthy();
    fireEvent.focus(container.querySelector(".reviewer-chip-badge")!);
    expect(screen.getByRole("tooltip").textContent).toContain("stale");
  });

  it("shows no re-request button for a bare, not-yet-answered request", () => {
    const { container } = render(<ReviewerStrip reviewers={[reviewer({ state: "REQUESTED" })]} />);
    expect(container.querySelector(".reviewer-request-btn")).toBeNull();
  });

  it("shows no re-request button for a still-pending review", () => {
    const { container } = render(<ReviewerStrip reviewers={[reviewer({ state: "PENDING" })]} />);
    expect(container.querySelector(".reviewer-request-btn")).toBeNull();
  });

  it("shows a re-request button for a completed review (approved, changes requested, commented, dismissed)", () => {
    for (const state of ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"] as const) {
      const { container, unmount } = render(<ReviewerStrip reviewers={[reviewer({ state })]} />);
      expect(container.querySelector(".reviewer-request-btn"), state).toBeTruthy();
      unmount();
    }
  });

  it("clicking re-request calls the action with the reviewer's login", async () => {
    const spy = vi.spyOn(actions, "requestReviewerAgain").mockResolvedValue(undefined);
    const { container } = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
    );
    fireEvent.click(container.querySelector(".reviewer-request-btn")!);
    await waitFor(() => expect(spy).toHaveBeenCalledWith("alice"));
  });

  it("disables the button and shows a pending glyph while the request is in flight", async () => {
    const { spy, release } = heldRequest();
    vi.stubGlobal("fetch", spy);
    const { container } = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
    );
    const button = requestButton(container);
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));
    expect(button.textContent).toBe("…");
    release();
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(button.textContent).toBe("↻");
  });

  it("a second click while pending does not fire a second request (single-flight)", async () => {
    const { spy, release, posts } = heldRequest();
    vi.stubGlobal("fetch", spy);
    const { container } = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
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

  it("a chip REMOUNTED mid-request still reads as pending, and its click is a no-op", async () => {
    // The bug this replaced: pending state lived in the component, so a tab
    // switch (unmount) threw it away and the remounted chip rendered enabled
    // while the request was still in flight — clicking it issued nothing and
    // toasted nothing, a dead button. The registry outlives the component.
    const { spy, release, posts } = heldRequest();
    vi.stubGlobal("fetch", spy);
    const first = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
    );
    fireEvent.click(requestButton(first.container));
    await waitFor(() => expect(requestButton(first.container).disabled).toBe(true));
    first.unmount();
    const second = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
    );
    const remounted = requestButton(second.container);
    expect(remounted.disabled).toBe(true);
    expect(remounted.textContent).toBe("…");
    release();
    await waitFor(() => expect(requestButton(second.container).disabled).toBe(false));
    expect(posts()).toBe(1);
  });

  it("keys the guard per PR, so the same login stays actionable on another PR", async () => {
    const { spy, release, posts } = heldRequest();
    vi.stubGlobal("fetch", spy);
    const { container } = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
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
    const { container } = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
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
    const { container } = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
    );
    fireEvent.click(requestButton(container));
    await waitFor(() =>
      expect(useUi.getState().toast).toBe("Re-request review failed: gh said no"),
    );
    expect(requestButton(container).disabled).toBe(false);
  });
});
