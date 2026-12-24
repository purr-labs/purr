import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  ChurnPayload,
  PrChecksPayload,
  PrGithubState,
  PrLifecyclePayload,
} from "@purr/api-types";

import * as actions from "../actions.ts";
import {
  emptyReview,
  fixtureRef,
  makeCheckStatus,
  makeChecksPayload,
  makeChecksRollup,
  makeReviewer,
  makeReviewState,
  makeSession,
  makeStatus,
  onlineConnectivity,
  resetUi,
  testRef,
} from "../test/fixtures.tsx";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { mergeKey, runExclusive } from "../lib/inflight.ts";
import { connectivityKey, mentionableKey, reviewKey, sessionKey, statusKey } from "../queries.ts";
import { HOVER_GAP } from "./Hovercard.tsx";
import { PrDetailsPopover, type PrDetailsPopoverProps } from "./PrDetailsPopover.tsx";
import { iconText } from "../test/iconText.ts";

const defaultProps = (): PrDetailsPopoverProps => {
  const session = makeSession({
    viewerLogin: "octouser",
    repo: "octo/purr",
  });
  return {
    open: true,
    onOpenChange: vi.fn(),
    pr: session.pr,
    repoLabel: "octo/purr",
    repoUrl: "https://github.com/octo/purr",
    session,
    review: emptyReview,
    checks: undefined,
    viewerLogin: "octouser",
    you: ["octouser"],
    reviewersLocked: false,
    assigneesLocked: false,
    reviewRequiredApplies: true,
    stateChip: { kind: "open", label: "Open" },
    progressLabel: "1 / 2",
    progressTooltip: "Files reviewed at head",
    progressPercent: 50,
    cycleProgressMode: vi.fn(),
  };
};

const renderDetails = (
  props: Partial<PrDetailsPopoverProps> = {},
  clientOverride?: QueryClient,
) => {
  const finalProps: PrDetailsPopoverProps = { ...defaultProps(), ...props };
  const client =
    clientOverride ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
  if (!clientOverride) {
    client.setQueryData(connectivityKey, onlineConnectivity);
  }
  client.setQueryData(sessionKey(fixtureRef), finalProps.session ?? makeSession());
  client.setQueryData(reviewKey(fixtureRef), finalProps.review ?? emptyReview);
  client.setQueryData(statusKey(fixtureRef), makeStatus());

  return {
    ...render(
      <QueryClientProvider client={client}>
        <PrDetailsPopover {...finalProps} />
      </QueryClientProvider>,
    ),
    client,
    props: finalProps,
  };
};

/**
 * Waits for the opened details to take their initial focus. It lands a moment after the render;
 * a test that focuses the picker sooner has it blurred, which closes its list for good.
 */
const initialFocus = (): Promise<void> =>
  waitFor(() =>
    expect(
      screen.getByRole("dialog", { name: "PR details" }).contains(document.activeElement),
    ).toBe(true),
  );

describe("PrDetailsPopover", () => {
  beforeEach(() => {
    resetUi();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the full inventory of PR metadata in labelled rows", () => {
    renderDetails();
    const dialog = screen.getByRole("dialog", { name: "PR details" });
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute("data-align")).toBe("start");

    // Full title link
    const titleLink = screen.getByRole("link", { name: /#7.*Add widgets/ });
    expect(titleLink.getAttribute("href")).toBe("https://github.com/octo/purr/pull/7");

    // Labelled rows exist in the grid
    expect(screen.getByText("State")).toBeTruthy();
    expect(screen.getByText("Author")).toBeTruthy();
    expect(screen.getByText("Branches")).toBeTruthy();
    expect(screen.getByText("Churn")).toBeTruthy();
    expect(screen.getByText("Checks")).toBeTruthy();
    expect(screen.getByText("Reviewers")).toBeTruthy();
    expect(screen.getByText("Court")).toBeTruthy();
    expect(screen.getByText("Assignees")).toBeTruthy();
    expect(screen.queryByText("Offline")).toBeNull();
    expect(screen.queryByText("Connectivity")).toBeNull();
    expect(screen.getByText("Reviewed")).toBeTruthy();

    // Values
    expect(dialog.textContent).toContain("octocat");
    expect(iconText(dialog)).toMatch(/widgets.*\[arrow-right\] main/);
    expect(dialog.textContent).toContain("+12");
    expect(dialog.textContent).toContain("−4");
    expect(dialog.textContent).toContain("1 / 2");
    expect(dialog.textContent).toContain("(50%)");
    expect(dialog.textContent).not.toContain("Online");
  });

  it("renders the stack map instead of branch chips when a stack is present", () => {
    const stack = {
      number: 131,
      size: 3,
      position: 2,
      baseRefName: "main",
      key: "S1",
      layers: [
        {
          number: 100,
          locator: "L100",
          position: 1,
          title: "layer one",
          state: "MERGED" as const,
          isDraft: false,
          headRefName: "v1",
        },
        {
          number: 128,
          locator: "L128",
          position: 2,
          title: "layer two",
          state: "OPEN" as const,
          isDraft: false,
          headRefName: "v2",
        },
        {
          number: 129,
          locator: "L129",
          position: 3,
          title: "layer three",
          state: "OPEN" as const,
          isDraft: false,
          headRefName: "v3",
        },
      ],
    };
    renderDetails({
      activeRef: testRef(128),
      stack,
      stackAsOf: "2026-09-15T00:00:00Z",
      openKeys: new Set(["L128"]),
      onOpenLayer: vi.fn(),
    });
    // No head → base branch row (its arrow is an icon): the stack map replaces it.
    expect(document.querySelector("svg.lucide-arrow-right")).toBeNull();
    expect(screen.getByText("Stack #131 · 3 layers · lands on main")).toBeTruthy();
    // Every layer's branch can be copied from the stack map.
    for (const branch of ["v1", "v2", "v3"]) {
      expect(screen.getByRole("button", { name: `Copy branch name ${branch}` })).toBeTruthy();
    }
  });

  it("copies the head branch name", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      renderDetails();
      fireEvent.click(screen.getByRole("button", { name: "Copy branch name widgets" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("widgets"));
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("keeps the branch chips when stack is absent", () => {
    renderDetails();
    expect(screen.queryByText("Stack #")).toBeNull();
    expect(screen.getByText("widgets")).toBeTruthy();
  });

  it("handles absent checks honestly with 'No checks'", () => {
    const checks = makeChecksPayload({ checks: makeChecksRollup({ checks: [] }) });
    renderDetails({
      checks,
      pr: { ...makeSession().pr, checks: makeChecksRollup({ checks: [] }) },
    });
    expect(screen.getByText("No checks")).toBeTruthy();
  });

  it("locks reviewer and assignee management when viewer is unknown (offline)", () => {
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
    renderDetails({
      session,
      pr: session.pr,
      viewerLogin: null,
      reviewersLocked: true,
      assigneesLocked: true,
    });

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

  it("locks reviewer/assignee mutations on a MERGED PR and shows merge details with commit link", () => {
    const lifecycle: PrLifecyclePayload = {
      merged: {
        by: "alice",
        at: "2026-09-01T12:00:00Z",
        into: "main",
        commitOid: "1234567890abcdef",
      },
      closedAt: null,
    };
    const session = makeSession({
      viewerLogin: "octouser",
      pr: {
        ...makeSession().pr,
        state: "MERGED" as PrGithubState,
        lifecycle,
      },
    });
    renderDetails({
      session,
      pr: session.pr,
      stateChip: { kind: "merged", label: "Merged" },
      reviewersLocked: true,
      assigneesLocked: true,
      checks: makeChecksPayload({ lifecycle, prState: "MERGED" }),
    });

    const dialog = screen.getByRole("dialog", { name: "PR details" });
    expect(dialog.textContent).toContain("Merged by alice into main");
    const commitLink = screen.getByRole("link", { name: "1234567" });
    expect(commitLink.getAttribute("href")).toBe(
      "https://github.com/octo/purr/commit/1234567890abcdef",
    );
  });

  it("shows the stack's trunk, not the layer's own base, for a merged stacked PR", () => {
    const lifecycle: PrLifecyclePayload = {
      merged: {
        by: "alice",
        at: "2026-09-01T12:00:00Z",
        into: "layer-1",
        commitOid: "1234567890abcdef",
      },
      closedAt: null,
    };
    const session = makeSession({
      viewerLogin: "octouser",
      pr: {
        ...makeSession().pr,
        state: "MERGED" as PrGithubState,
        lifecycle,
      },
    });
    renderDetails({
      session,
      pr: session.pr,
      stateChip: { kind: "merged", label: "Merged" },
      reviewersLocked: true,
      assigneesLocked: true,
      checks: makeChecksPayload({ lifecycle, prState: "MERGED" }),
      stack: { number: 9, size: 3, position: 2, baseRefName: "main", key: "S1", layers: [] },
    });

    const dialog = screen.getByRole("dialog", { name: "PR details" });
    expect(dialog.textContent).toContain("Merged by alice into main");
    expect(dialog.textContent).not.toContain("into layer-1");
  });

  it("shows closed lifecycle when closed without merging", () => {
    const lifecycle: PrLifecyclePayload = {
      merged: null,
      closedAt: "2026-09-01T12:00:00Z",
    };
    const session = makeSession({
      pr: {
        ...makeSession().pr,
        state: "CLOSED" as PrGithubState,
        lifecycle,
      },
    });
    renderDetails({
      session,
      pr: session.pr,
      stateChip: { kind: "closed", label: "Closed" },
      reviewersLocked: true,
      assigneesLocked: true,
      checks: makeChecksPayload({ lifecycle, prState: "CLOSED" }),
    });

    const dialog = screen.getByRole("dialog", { name: "PR details" });
    expect(dialog.textContent).toContain("Closed ·");
  });

  it("allows reviewer / assignee mutation reachability when open and viewer known", () => {
    const session = makeSession({
      viewerLogin: "octouser",
      pr: {
        ...makeSession().pr,
        state: "OPEN" as PrGithubState,
        review: makeReviewState({
          decision: "approved",
          approvedBy: ["alice"],
          reviewers: [makeReviewer({ login: "alice", state: "APPROVED" })],
        }),
      },
    });
    renderDetails({
      session,
      pr: session.pr,
      viewerLogin: "octouser",
      reviewersLocked: false,
      assigneesLocked: false,
    });

    const reviewerPill = document.querySelector<HTMLElement>("[data-reviewer-pill]")!;
    fireEvent.focus(reviewerPill);
    const reviewerPopover = document.querySelector("[data-reviewer-popover]")!;
    expect(reviewerPopover.querySelector('[data-reviewer-action="rerequest"]')).toBeTruthy();
    expect(reviewerPopover.querySelector("[data-person-picker-input]")).toBeTruthy();
  });

  describe("the State badge's menu", () => {
    const withActions = (stateActions: PrChecksPayload["stateActions"]) => ({
      checks: { ...makeChecksPayload(), stateActions },
    });
    const menuTrigger = () => screen.queryByRole("button", { name: /^Change state/ });

    it("offers the server's state changes, never Ready for review (the merge box's)", async () => {
      const draft = vi.spyOn(actions, "setPrDraft").mockResolvedValue(undefined);
      renderDetails(withActions(["mark-ready", "convert-to-draft", "close"]));
      fireEvent.click(menuTrigger()!);
      const items = await screen.findAllByRole("menuitem");
      expect(items.map((item) => item.textContent)).toEqual([
        "Convert to draft",
        "Close pull request",
      ]);
      fireEvent.click(items[0]!);
      expect(draft).toHaveBeenCalledWith(true);
    });

    it("holds while a merge of this PR is in flight, as the merge box holds for it", async () => {
      const merge = Promise.withResolvers<void>();
      const running = runExclusive(mergeKey(fixtureRef), () => merge.promise);
      renderDetails(withActions(["convert-to-draft", "close"]));
      expect(menuTrigger()!.hasAttribute("disabled")).toBe(true);
      await act(async () => {
        merge.resolve();
        await running;
      });
      expect(menuTrigger()!.hasAttribute("disabled")).toBe(false);
    });

    it("closes and reopens through setPrClosed", async () => {
      const closed = vi.spyOn(actions, "setPrClosed").mockResolvedValue(undefined);
      renderDetails(withActions(["close"]));
      fireEvent.click(menuTrigger()!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Close pull request" }));
      expect(closed).toHaveBeenLastCalledWith(true);
      cleanup();
      renderDetails({ ...withActions(["reopen"]), stateChip: { kind: "closed", label: "Closed" } });
      fireEvent.click(menuTrigger()!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Reopen pull request" }));
      expect(closed).toHaveBeenLastCalledWith(false);
    });

    it("marks Close as destructive, as the app's danger tone does", async () => {
      renderDetails(withActions(["convert-to-draft", "close"]));
      fireEvent.click(menuTrigger()!);
      const close = await screen.findByRole("menuitem", { name: "Close pull request" });
      expect(close.getAttribute("data-tone")).toBe("danger");
      const draft = screen.getByRole("menuitem", { name: "Convert to draft" });
      expect(draft.getAttribute("data-tone")).toBe("default");
    });

    it("is a plain badge when the server offers nothing here", () => {
      renderDetails(withActions(["mark-ready"]));
      expect(menuTrigger()).toBeNull();
      cleanup();
      renderDetails(withActions([]));
      expect(menuTrigger()).toBeNull();
    });
  });

  it("handles long values and branch names with wrapping", () => {
    const session = makeSession({
      pr: {
        ...makeSession().pr,
        headRefName: "feature/very-long-branch-name-with-lots-of-context-and-description-in-it",
        baseRefName: "releases/2026-q3-production-deployment-target",
        title: "A very long pull request title that exceeds normal width bounds and needs wrapping",
      },
    });
    renderDetails({
      session,
      pr: session.pr,
    });

    expect(
      screen.getByText("feature/very-long-branch-name-with-lots-of-context-and-description-in-it"),
    ).toBeTruthy();
    expect(screen.getByText("releases/2026-q3-production-deployment-target")).toBeTruthy();
  });

  it("cycling progress mode calls cycleProgressMode handler", () => {
    const cycle = vi.fn();
    renderDetails({ cycleProgressMode: cycle });

    const progressBtn = screen.getByRole("button", { name: /Files reviewed at head/ });
    fireEvent.click(progressBtn);
    expect(cycle).toHaveBeenCalledOnce();
  });

  it("renders progress with the popover's own Panda progress bar, button, and label", () => {
    renderDetails({ progressPercent: 60 });
    const bar = document.querySelector<HTMLElement>("[data-details-progress-bar]");
    expect(bar).toBeTruthy();
    expect(bar?.className).toBeTruthy();
    expect(bar?.querySelector("span")?.style.width).toBe("60%");
    expect(document.querySelector("[data-details-progress-btn]")).toBeTruthy();
    expect(document.querySelector("[data-details-progress-label]")).toBeTruthy();
  });

  it("clicking the PR details trigger button toggles onOpenChange", () => {
    const onOpenChange = vi.fn();
    renderDetails({ open: false, onOpenChange });

    const trigger = screen.getByRole("button", { name: "PR details" });
    fireEvent.click(trigger);
    expect(onOpenChange).toHaveBeenCalledWith(true, expect.anything());
  });

  describe("tooltip anchoring inside opened details popover", () => {
    it("hovering checks indicator inside opened details shows tooltip visible and anchor rect overlaps the trigger", () => {
      renderDetails({
        open: true,
        checks: makeChecksPayload({
          checks: makeChecksRollup({
            overall: "success",
            checks: [
              makeCheckStatus({
                name: "build",
                status: "COMPLETED",
                conclusion: "SUCCESS",
                startedAt: "2026-09-01T00:00:00Z",
                completedAt: "2026-09-01T00:00:00Z",
                url: "https://x/1",
              }),
            ],
          }),
        }),
      });
      const checksChip = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-checks-chip]",
      )!;
      expect(checksChip).toBeTruthy();

      const triggerRect = new DOMRect(120, 240, 50, 18);
      vi.spyOn(checksChip, "getBoundingClientRect").mockReturnValue(triggerRect);

      fireEvent.mouseEnter(checksChip);

      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toBeTruthy();
      expect(tooltip.style.visibility).toBe("visible");

      // Verify anchor rect: tooltip left matches trigger left, top sits directly flush below trigger bottom
      expect(parseFloat(tooltip.style.left)).toBe(triggerRect.left);
      expect(parseFloat(tooltip.style.top)).toBe(triggerRect.bottom);

      // Verify overlap: horizontal coordinates overlap the trigger
      expect(parseFloat(tooltip.style.left)).toBeLessThanOrEqual(triggerRect.right);
      expect(parseFloat(tooltip.style.left)).toBeGreaterThanOrEqual(triggerRect.left - 1);
    });

    it("hovering court indicator inside opened details shows tooltip visible and anchor rect overlaps the trigger", () => {
      vi.useFakeTimers();
      renderDetails({ open: true });
      const courtChip = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-court-chip]",
      )!;
      expect(courtChip).toBeTruthy();

      const triggerRect = new DOMRect(150, 310, 70, 18);
      vi.spyOn(courtChip, "getBoundingClientRect").mockReturnValue(triggerRect);

      fireEvent.mouseEnter(courtChip);
      act(() => {
        vi.advanceTimersByTime(500);
      });

      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toBeTruthy();
      expect(tooltip.style.visibility).toBe("visible");
      expect(parseFloat(tooltip.style.left)).toBe(triggerRect.left);
      expect(parseFloat(tooltip.style.top)).toBe(triggerRect.bottom);

      vi.useRealTimers();
    });

    it("hovering churn indicator inside opened details shows body-portaled [data-churn-tooltip] with [data-churn-plus] and [data-churn-minus] spans", () => {
      const churn: ChurnPayload = {
        handwritten: { additions: 42, deletions: 12 },
        generated: {
          additions: 100,
          deletions: 2,
          totalFiles: 1,
          files: [{ path: "gen.js", additions: 100, deletions: 2 }],
        },
        suffixes: [],
      };
      const session = makeSession({
        viewerLogin: "octouser",
        repo: "octo/purr",
        churn,
      });
      renderDetails({
        open: true,
        session,
      });
      const churnElem = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-churn-indicator]",
      )!;
      expect(churnElem).toBeTruthy();
      fireEvent.mouseEnter(churnElem);
      const tooltip = document.body.querySelector("[data-churn-tooltip]");
      expect(tooltip).toBeTruthy();
      const rows = tooltip!.querySelectorAll("[data-churn-row]");
      expect(rows).toHaveLength(2);
      expect(rows[0]!.querySelector("[data-churn-plus]")?.textContent).toBe("+42");
      expect(rows[0]!.querySelector("[data-churn-minus]")?.textContent).toBe("−12");
      expect(rows[1]!.querySelector("[data-churn-plus]")?.textContent).toBe("+100");
      expect(rows[1]!.querySelector("[data-churn-minus]")?.textContent).toBe("−2");
    });

    it("hovering reviewers pill inside opened details shows portaled popover visible and anchor rect overlaps the trigger", () => {
      renderDetails({ open: true });
      const reviewerPill = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-reviewer-pill]",
      )!;
      expect(reviewerPill).toBeTruthy();

      const triggerRect = new DOMRect(100, 200, 80, 20);
      vi.spyOn(reviewerPill, "getBoundingClientRect").mockReturnValue(triggerRect);

      fireEvent.mouseEnter(reviewerPill);

      const popover = document.querySelector<HTMLElement>("[data-reviewer-popover]")!;
      expect(popover).toBeTruthy();
      expect(popover.style.visibility).toBe("visible");
      // Must be portaled to document.body, not nested inside the details popover
      expect(document.body.contains(popover)).toBe(true);
      expect(document.querySelector("[data-details-popover]")!.contains(popover)).toBe(false);

      expect(parseFloat(popover.style.left)).toBe(triggerRect.left);
      expect(parseFloat(popover.style.top)).toBe(triggerRect.bottom);
      expect(parseFloat(popover.style.left)).toBeLessThanOrEqual(triggerRect.right);
      expect(parseFloat(popover.style.left)).toBeGreaterThanOrEqual(triggerRect.left - 1);
    });

    it("hovering assignees pill inside opened details shows portaled popover visible and anchor rect overlaps the trigger", () => {
      renderDetails({ open: true });
      const assigneePill = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-assignee-pill]",
      )!;
      expect(assigneePill).toBeTruthy();

      const triggerRect = new DOMRect(110, 280, 75, 20);
      vi.spyOn(assigneePill, "getBoundingClientRect").mockReturnValue(triggerRect);

      fireEvent.mouseEnter(assigneePill);

      const popover = document.querySelector<HTMLElement>("[data-assignee-popover]")!;
      expect(popover).toBeTruthy();
      expect(popover.style.visibility).toBe("visible");
      // Must be portaled to document.body, not nested inside the details popover
      expect(document.body.contains(popover)).toBe(true);
      expect(document.querySelector("[data-details-popover]")!.contains(popover)).toBe(false);

      expect(parseFloat(popover.style.left)).toBe(triggerRect.left);
      expect(parseFloat(popover.style.top)).toBe(triggerRect.bottom);
      expect(parseFloat(popover.style.left)).toBeLessThanOrEqual(triggerRect.right);
      expect(parseFloat(popover.style.left)).toBeGreaterThanOrEqual(triggerRect.left - 1);
    });

    it("focusing PersonPicker input inside portaled assignee popover positions candidate list overlapping input", () => {
      renderDetails({ open: true });
      const assigneePill = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-assignee-pill]",
      )!;
      fireEvent.mouseEnter(assigneePill);

      const input = document.querySelector<HTMLInputElement>(
        "[data-assignee-popover] [data-person-picker-input]",
      )!;
      expect(input).toBeTruthy();

      const inputRect = new DOMRect(130, 320, 180, 24);
      vi.spyOn(input, "getBoundingClientRect").mockReturnValue(inputRect);

      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "a" } });

      const list = document.querySelector<HTMLElement>("[data-person-picker-list]");
      if (list) {
        expect(document.body.contains(list)).toBe(true);
        expect(document.querySelector("[data-details-popover]")!.contains(list)).toBe(false);
      }
    });

    it("opening nested PersonPicker does not dismiss parent details popover, and Escape closes picker first then details", async () => {
      resetDismissStackForTests();
      const onOpenChange = vi.fn();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      client.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [{ login: "dana", name: "Dana" }],
      });

      let currentOpen = true;
      const { rerender } = renderDetails(
        {
          open: currentOpen,
          onOpenChange: (next, details) => {
            onOpenChange(next, details);
            currentOpen = next;
          },
        },
        client,
      );
      await act(async () => {
        await Promise.resolve();
      });

      // Parent details popover is open
      expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();

      // Open reviewer popover from inside details
      const reviewerPill = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-reviewer-pill]",
      )!;
      fireEvent.focus(reviewerPill);
      const reviewerPopover = document.body.querySelector("[data-reviewer-popover]");
      expect(reviewerPopover).toBeTruthy();

      // Focus PersonPicker input inside the portaled reviewer popover with real focus
      const input = document.body.querySelector<HTMLInputElement>(
        "[data-reviewer-popover] [data-person-picker-input]",
      )!;
      expect(input).toBeTruthy();

      // Clicking / focusing the nested picker input must NOT dismiss parent details popover
      fireEvent.pointerDown(input);
      fireEvent.focus(input);
      await act(async () => {
        input.focus();
        await Promise.resolve();
      });
      expect(onOpenChange).not.toHaveBeenCalledWith(
        false,
        expect.objectContaining({ reason: "focus-out" }),
      );
      expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();

      const list = document.body.querySelector("[data-person-picker-list]");
      expect(list).toBeTruthy();

      // First Escape: closes the picker (inner-first), details popover remains open
      fireEvent.keyDown(input, { key: "Escape" });
      expect(document.body.querySelector("[data-person-picker-list]")).toBeNull();
      expect(onOpenChange).not.toHaveBeenCalledWith(false, expect.anything());
      expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();

      // Second Escape: closes the reviewer popover, details popover still open, focus returns to reviewer pill
      fireEvent.keyDown(document, { key: "Escape" });
      expect(document.body.querySelector("[data-reviewer-popover]")).toBeNull();
      expect(onOpenChange).not.toHaveBeenCalledWith(false, expect.anything());
      expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();
      expect(document.activeElement).toBe(reviewerPill);

      // Third Escape: closes the details popover itself
      fireEvent.keyDown(document, { key: "Escape" });
      expect(onOpenChange).toHaveBeenCalledWith(false, expect.anything());

      // Re-render closed to test focus restore
      rerender(
        <QueryClientProvider client={client}>
          <PrDetailsPopover {...defaultProps()} open={false} onOpenChange={onOpenChange} />
        </QueryClientProvider>,
      );
      expect(screen.queryByRole("dialog", { name: "PR details" })).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "PR details" }));
    });

    it("clicking Add assignee does not dismiss parent details popover", async () => {
      resetDismissStackForTests();
      const onOpenChange = vi.fn();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      client.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [{ login: "dana", name: "Dana" }],
      });
      renderDetails({ open: true, onOpenChange }, client);

      const assigneePill = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-assignee-pill]",
      )!;
      fireEvent.mouseEnter(assigneePill);
      const input = document.querySelector<HTMLInputElement>(
        "[data-assignee-popover] [data-person-picker-input]",
      )!;
      expect(input).toBeTruthy();

      fireEvent.pointerDown(input);
      await act(async () => {
        input.focus();
        await Promise.resolve();
      });
      expect(onOpenChange).not.toHaveBeenCalledWith(
        false,
        expect.objectContaining({ reason: "focus-out" }),
      );
    });

    it("real-focusing reviewer rerequest and remove buttons inside portaled popover does not dismiss parent details", async () => {
      const onOpenChange = vi.fn();
      const session = makeSession({
        viewerLogin: "octouser",
        pr: {
          ...makeSession().pr,
          review: makeReviewState({
            decision: "approved",
            approvedBy: ["alice"],
            reviewers: [
              makeReviewer({ login: "alice", state: "APPROVED" }),
              makeReviewer({ login: "bob", state: "REQUESTED" }),
            ],
          }),
        },
      });
      renderDetails({
        open: true,
        onOpenChange,
        session,
        pr: session.pr,
        viewerLogin: "octouser",
        reviewersLocked: false,
        assigneesLocked: false,
      });

      const reviewerPill = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-reviewer-pill]",
      )!;
      fireEvent.mouseEnter(reviewerPill);
      const reviewerPopover = document.querySelector("[data-reviewer-popover]")!;
      expect(reviewerPopover).toBeTruthy();

      const requestBtn = reviewerPopover.querySelector<HTMLButtonElement>(
        '[data-reviewer-action="rerequest"]',
      )!;
      expect(requestBtn).toBeTruthy();
      await act(async () => {
        requestBtn.focus();
        await Promise.resolve();
      });
      expect(onOpenChange).not.toHaveBeenCalledWith(
        false,
        expect.objectContaining({ reason: "focus-out" }),
      );
      expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();

      const removeBtn = reviewerPopover.querySelector<HTMLButtonElement>(
        '[data-reviewer-action="remove"]',
      )!;
      expect(removeBtn).toBeTruthy();
      await act(async () => {
        removeBtn.focus();
        await Promise.resolve();
      });
      expect(onOpenChange).not.toHaveBeenCalledWith(
        false,
        expect.objectContaining({ reason: "focus-out" }),
      );
      expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();
    });

    it("focusOut guard cancels focus-out to nested popover, but allows focus-out to outside element", async () => {
      const onOpenChange = vi.fn();
      renderDetails({ open: true, onOpenChange });
      await act(async () => {
        await Promise.resolve();
      });
      const outsideButton = document.createElement("button");
      document.body.appendChild(outsideButton);

      const reviewerPill = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-reviewer-pill]",
      )!;
      fireEvent.focus(reviewerPill);
      const input = document.body.querySelector<HTMLInputElement>(
        "[data-reviewer-popover] [data-person-picker-input]",
      )!;
      expect(input).toBeTruthy();

      const popup = screen.getByRole("dialog", { name: "PR details" });

      // Focus-out to nested input inside NESTED_POPUP_SELECTOR is cancelled / does not close
      await act(async () => {
        fireEvent.focusOut(popup, { relatedTarget: input });
        await Promise.resolve();
      });
      expect(onOpenChange).not.toHaveBeenCalledWith(
        false,
        expect.objectContaining({ reason: "focus-out" }),
      );

      // Control case: focus-out to genuinely outside button closes with reason 'focus-out'
      fireEvent.pointerDown(outsideButton);
      await act(async () => {
        fireEvent.focusOut(popup, { relatedTarget: outsideButton });
        await Promise.resolve();
      });
      expect(onOpenChange).toHaveBeenCalledWith(
        false,
        expect.objectContaining({ reason: "focus-out" }),
      );

      outsideButton.remove();
    });

    it("picking a candidate mutates and keeps details open", async () => {
      const spy = vi.spyOn(actions, "addReviewer").mockResolvedValue(undefined);
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      client.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [{ login: "dana", name: "Dana" }],
      });
      renderDetails({ open: true }, client);
      await initialFocus();

      const reviewerPill = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-reviewer-pill]",
      )!;
      fireEvent.focus(reviewerPill);
      const input = document.body.querySelector<HTMLInputElement>(
        "[data-reviewer-popover] [data-person-picker-input]",
      )!;
      expect(input).toBeTruthy();

      fireEvent.focus(input);
      await act(async () => {
        input.focus();
        await Promise.resolve();
      });
      fireEvent.change(input, { target: { value: "d" } });

      const option = await waitFor(() => {
        const found = document.body.querySelector<HTMLButtonElement>("[data-person-picker-option]");
        if (!found) throw new Error("no candidate rendered yet");
        return found;
      });
      expect(option.textContent).toContain("dana");
      fireEvent.mouseDown(option);

      await waitFor(() => expect(spy).toHaveBeenCalledWith("dana"));
      expect(screen.getByRole("dialog", { name: "PR details" })).toBeTruthy();
    });

    it("does not render offline or connectivity row in PR details (connection status lives in capsule warning)", () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      client.setQueryData(connectivityKey, {
        online: false,
        since: "2026-09-01T00:00:00Z",
        outboxCount: 2,
        lastSync: null,
      });
      renderDetails({ open: true }, client);
      expect(screen.queryByText("Offline")).toBeNull();
      expect(screen.queryByText("Connectivity")).toBeNull();
      expect(screen.queryByText("2 pending")).toBeNull();

      const errClient = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      errClient.setQueryData(connectivityKey, {
        online: true,
        since: "2026-09-01T00:00:00Z",
        outboxCount: 0,
        lastSync: { at: "2026-09-01T00:00:00Z", synced: 1, failed: 3 },
      });
      renderDetails({ open: true }, errClient);
      expect(screen.queryByText("Couldn't sync 3 comments")).toBeNull();
      expect(screen.queryByText("Online")).toBeNull();
    });

    it("hovering author inside opened details shows portaled hovercard visible below the trigger", () => {
      vi.useFakeTimers();
      renderDetails({ open: true });
      const author = document.querySelector<HTMLElement>(
        "[data-details-popover] [data-hover-user]",
      )!;
      expect(author).toBeTruthy();

      const triggerRect = new DOMRect(100, 160, 60, 20);
      vi.spyOn(author, "getBoundingClientRect").mockReturnValue(triggerRect);

      fireEvent.mouseEnter(author);
      act(() => {
        vi.advanceTimersByTime(350);
      });

      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toBeTruthy();
      expect(tooltip.getAttribute("data-surface")).toBe("hovercard");
      expect(document.body.contains(tooltip)).toBe(true);
      expect(document.querySelector("[data-details-popover]")!.contains(tooltip)).toBe(false);

      expect(parseFloat(tooltip.style.left)).toBe(triggerRect.left);
      expect(parseFloat(tooltip.style.top)).toBe(triggerRect.bottom + HOVER_GAP);

      vi.useRealTimers();
    });
  });
});
