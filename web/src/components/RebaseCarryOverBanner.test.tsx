import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import type { CarryOverEntry, ChangedSinceReviewEntry } from "@purr/api-types";

import {
  fixtureRef,
  makeLastReview,
  makeSession,
  renderWithData,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { JumpBar } from "./JumpBar.tsx";
import { RebaseCarryOverBanner } from "./RebaseCarryOverBanner.tsx";

const makeCarryOver = (overrides: Partial<CarryOverEntry> = {}): CarryOverEntry => ({
  oldTips: ["oldtip1"],
  head: "head1",
  mode: "commits",
  matched: 2,
  unmatched: 0,
  keptLines: 8,
  lostLines: 2,
  at: "2026-11-01T00:00:00Z",
  ...overrides,
});

const makeChangedEntry = (path: string): ChangedSinceReviewEntry => ({
  fileId: `base:${path}`,
  items: [],
  path,
  headPath: path,
  status: "changed",
  lines: 2,
  groups: [],
});

describe("RebaseCarryOverBanner", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  afterEach(() => {
    queryClient.clear();
  });

  it("is hidden when carryOver is null or scope is not head", () => {
    const noCarry = renderWithData(<RebaseCarryOverBanner />, { session: makeSession() });
    expect(noCarry.container.querySelector('[data-discovery-hint="rebase-carryover"]')).toBeNull();
    noCarry.unmount();

    resetUi({ scope: "c1oid", path: "src/widget.ts" });
    const commitScopeSession = makeSession({
      summary: {
        total: 4,
        reviewed: 3,
        remaining: 1,
        size: { total: 20, reviewed: 10 },
        sizeExcludingGenerated: { total: 20, reviewed: 10 },
        changedSinceReview: [makeChangedEntry("src/widget.ts")],
        unplacedReviews: 0,
        carryOver: makeCarryOver(),
        mode: "shown",
      },
    });
    const wrongScope = renderWithData(<RebaseCarryOverBanner />, { session: commitScopeSession });
    expect(
      wrongScope.container.querySelector('[data-discovery-hint="rebase-carryover"]'),
    ).toBeNull();
  });

  it("renders accurate counts when carryOver and changedSinceReview are present at head", () => {
    const session = makeSession({
      summary: {
        total: 5,
        reviewed: 3,
        remaining: 2,
        size: { total: 40, reviewed: 25 },
        sizeExcludingGenerated: { total: 40, reviewed: 25 },
        changedSinceReview: [makeChangedEntry("src/widget.ts"), makeChangedEntry("src/other.ts")],
        unplacedReviews: 0,
        carryOver: makeCarryOver(),
        mode: "shown",
      },
    });
    renderWithData(<RebaseCarryOverBanner />, { session });
    const banner = screen.getByRole("status");
    expect(banner.getAttribute("data-discovery-hint")).toBe("rebase-carryover");
    expect(banner.textContent).toContain("Push carried over your review (3/5 files reviewed)");
    expect(banner.textContent).toContain("2 files changed since review.");
  });

  it("renders carryOverLine accurately when changedSinceReview is empty", () => {
    const session = makeSession({
      summary: {
        total: 3,
        reviewed: 3,
        remaining: 0,
        size: { total: 30, reviewed: 30 },
        sizeExcludingGenerated: { total: 30, reviewed: 30 },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: makeCarryOver({ keptLines: 5, lostLines: 0 }),
        mode: "shown",
      },
    });
    renderWithData(<RebaseCarryOverBanner />, { session });
    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain(
      "Carried your review across the rewrite: 5 lines kept, 0 changed or removed",
    );
  });

  it("opens ChangedSinceNotice and retires the banner when 'Review changes' is clicked", () => {
    const session = makeSession({
      summary: {
        total: 4,
        reviewed: 3,
        remaining: 1,
        size: { total: 20, reviewed: 10 },
        sizeExcludingGenerated: { total: 20, reviewed: 10 },
        changedSinceReview: [makeChangedEntry("src/widget.ts")],
        unplacedReviews: 0,
        carryOver: makeCarryOver(),
        mode: "shown",
      },
    });
    const { container } = renderWithData(<RebaseCarryOverBanner />, { session });
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(useUi.getState().sinceNotice).toEqual({ prKey: "L1", only: null });
    expect(useUi.getState().dismissedHints).toContain("rebase-carryover");
    expect(container.querySelector('[data-discovery-hint="rebase-carryover"]')).toBeNull();
  });

  it("switches to since scope and retires the banner when 'Review changes' is clicked with no changedSinceReview entries", () => {
    const session = makeSession({
      lastReview: makeLastReview({ reviewedOid: "aaaa11", reviewedShort: "aaaa11" }),
      summary: {
        total: 4,
        reviewed: 3,
        remaining: 1,
        size: { total: 20, reviewed: 10 },
        sizeExcludingGenerated: { total: 20, reviewed: 10 },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: makeCarryOver(),
        mode: "shown",
      },
    });
    seedSession(queryClient, fixtureRef, session);
    const { container } = renderWithData(<RebaseCarryOverBanner />, { session });
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(useUi.getState().scope).toBe("since:aaaa11");
    expect(useUi.getState().dismissedHints).toContain("rebase-carryover");
    expect(container.querySelector('[data-discovery-hint="rebase-carryover"]')).toBeNull();
  });

  it("opens Help on the Guide tab and retires the banner when 'How it works' is clicked", () => {
    const session = makeSession({
      summary: {
        total: 4,
        reviewed: 3,
        remaining: 1,
        size: { total: 20, reviewed: 10 },
        sizeExcludingGenerated: { total: 20, reviewed: 10 },
        changedSinceReview: [makeChangedEntry("src/widget.ts")],
        unplacedReviews: 0,
        carryOver: makeCarryOver(),
        mode: "shown",
      },
    });
    const { container } = renderWithData(<RebaseCarryOverBanner />, { session });
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().helpInitialTab).toBe("guide");
    expect(useUi.getState().dismissedHints).toContain("rebase-carryover");
    expect(container.querySelector('[data-discovery-hint="rebase-carryover"]')).toBeNull();
  });

  it("dismisses cleanly and records dismissal in dismissedHints", () => {
    const session = makeSession({
      summary: {
        total: 4,
        reviewed: 3,
        remaining: 1,
        size: { total: 20, reviewed: 10 },
        sizeExcludingGenerated: { total: 20, reviewed: 10 },
        changedSinceReview: [makeChangedEntry("src/widget.ts")],
        unplacedReviews: 0,
        carryOver: makeCarryOver(),
        mode: "shown",
      },
    });
    const { container } = renderWithData(<JumpBar />, { session });
    expect(container.querySelector('[data-discovery-hint="rebase-carryover"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss carry-over notice" }));
    expect(container.querySelector('[data-discovery-hint="rebase-carryover"]')).toBeNull();
    expect(useUi.getState().dismissedHints).toContain("rebase-carryover");
  });

  it("hides when showDiscoveryHints is false", () => {
    resetUi({ scope: "head", path: "src/widget.ts", showDiscoveryHints: false });
    const session = makeSession({
      summary: {
        total: 4,
        reviewed: 3,
        remaining: 1,
        size: { total: 20, reviewed: 10 },
        sizeExcludingGenerated: { total: 20, reviewed: 10 },
        changedSinceReview: [makeChangedEntry("src/widget.ts")],
        unplacedReviews: 0,
        carryOver: makeCarryOver(),
        mode: "shown",
      },
    });
    const { container } = renderWithData(<RebaseCarryOverBanner />, { session });
    expect(container.querySelector('[data-discovery-hint="rebase-carryover"]')).toBeNull();
  });
});
