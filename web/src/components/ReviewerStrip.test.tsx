import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReviewerStatusPayload } from "@purr/api-types";

import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import * as actions from "../actions.ts";
import { ReviewerStrip } from "./ReviewerStrip.tsx";

const reviewer = (overrides: Partial<ReviewerStatusPayload> = {}): ReviewerStatusPayload => ({
  login: "alice",
  state: "REQUESTED",
  reviewedCommitOid: null,
  stale: false,
  ...overrides,
});

describe("ReviewerStrip", () => {
  beforeEach(() => resetUi({ pr: fixtureRef }));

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
    let resolveRequest!: () => void;
    vi.spyOn(actions, "requestReviewerAgain").mockImplementation(
      () => new Promise((resolve) => (resolveRequest = resolve)),
    );
    const { container } = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
    );
    const button = container.querySelector<HTMLButtonElement>(".reviewer-request-btn")!;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));
    expect(button.textContent).toBe("…");
    resolveRequest();
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it("a second click while pending does not fire a second request (single-flight)", async () => {
    let calls = 0;
    let resolveRequest!: () => void;
    vi.spyOn(actions, "requestReviewerAgain").mockImplementation(() => {
      calls += 1;
      return new Promise((resolve) => (resolveRequest = resolve));
    });
    const { container } = render(
      <ReviewerStrip reviewers={[reviewer({ login: "alice", state: "APPROVED" })]} />,
    );
    const button = container.querySelector<HTMLButtonElement>(".reviewer-request-btn")!;
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));
    fireEvent.click(button); // ignored — the button is disabled, and the handler itself also guards
    expect(calls).toBe(1);
    resolveRequest();
  });
});
