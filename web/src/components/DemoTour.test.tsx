import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  DemoTourPayload,
  LocalChangeOfferPayload,
  ReviewPayload,
  SessionPayload,
} from "@purr/api-types";

import { TOUR_STEP_IDS, type TourProgress, type TourStepId } from "../lib/demoTour.ts";
import { CONTEXT_STEPS, FULL_CONTEXT } from "../lib/diff.ts";
import { shortcutText } from "../lib/shortcuts.ts";
import { readGlobal, resetUiState } from "../lib/uiState.ts";
import { notesKey, reviewKey } from "../queries.ts";
import { sessionQuery, useSession } from "../queries/session.ts";
import { queryClient } from "../queryClient.ts";
import { addPending, pendingFor, removePending, resetPendingReview } from "../lib/pendingReview.ts";
import { runPrWrite } from "../queries/acting.ts";
import { effectiveContext, showMoveComparison, useUi } from "../store.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeFile,
  makeSession,
  makeThread,
  makeTimelineReview,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { PYTHON_TOUR, TOUR, tourSession, VIEWER } from "../test/demoTourFixtures.ts";
import { useTourFollow } from "../tourChange.ts";
import { setReviewed } from "../actions.ts";
import { DemoTour } from "./DemoTour.tsx";
import { launchAnswer } from "../test/hosts.ts";

// The fix's reviewed write, observed rather than sent: the tour's own button makes it.
vi.mock("../actions.ts", async (actual) => ({
  ...(await actual<typeof import("../actions.ts")>()),
  setReviewed: vi.fn(async () => {}),
}));

/**
 * The app shell's active session read and its follow of tour changes (`useTourFollow`), mounted
 * beside the tour as App does.
 */
const TourFollow = (): null => {
  useSession();
  useTourFollow();
  return null;
};

const renderTour = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <TourFollow />
      <DemoTour />
    </QueryClientProvider>,
  );

const seed = (
  session: Parameters<typeof seedSession>[2] = tourSession(),
  review: ReviewPayload = emptyReview,
) => {
  seedSession(queryClient, fixtureRef, session);
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(notesKey(fixtureRef, session.snapshotId ?? "unbound"), emptyNotes);
};

/** The session's answer changed to `session`, as a refetch after a write brings it. */
const sessionAnswers = (session: SessionPayload): void => {
  act(() => {
    seedSession(queryClient, fixtureRef, session);
  });
};

/** Progress of `steps` made on change `change` (the demo tab's own by default). */
const on = (steps: readonly TourStepId[], change = fixtureRef.locator) => ({
  change,
  steps,
  evidence: {},
});

/** Progress of `steps` recorded on change `change`, each with what the review showed then. */
const seen = (steps: readonly TourStepId[], change = fixtureRef.locator) => ({
  change,
  steps,
  evidence: expect.objectContaining(
    Object.fromEntries(steps.map((id) => [id, expect.any(String)])),
  ),
});

/**
 * The steps recorded per scenario, each with its change and what it showed: the baseline the tour
 * keeps before a push (`reviewedBeforePush`) left out, and a scenario with no step left out.
 */
const stepsIn = (progress: TourProgress): TourProgress =>
  Object.fromEntries(
    Object.entries(progress)
      .filter(([, { steps }]) => steps.length > 0)
      .map(([scenario, { change, steps, evidence }]) => [scenario, { change, steps, evidence }]),
  );
const recordedSteps = (): TourProgress => stepsIn(useUi.getState().tourSteps);

/** The TypeScript tour's progress on the demo tab's change set to `steps`. */
const progress = (steps: readonly TourStepId[], scenario = TOUR.scenario.id): void => {
  useUi.setState({ tourSteps: { [scenario]: on(steps) } });
};

/** Every counted step but `left`. */
const allBut = (...left: TourStepId[]): TourStepId[] =>
  TOUR_STEP_IDS.filter((id) => !left.includes(id));

/** `session` with a review of the viewer's that the change moved on from: a range to open. */
const sinceReviewSession = (session: SessionPayload): SessionPayload => ({
  ...session,
  lastReview: {
    anchor: "review-1",
    reviewedOid: "a".repeat(40),
    reviewedShort: "aaaaaaa",
    submittedAt: "2026-11-18T11:30:00Z",
    state: "COMMENTED",
    status: "changes",
    baseline: "exact",
    baseChanged: false,
  },
});

const SINCE = `since:${"a".repeat(40)}`;

/** A pushed change with a range since the viewer's review, its view loaded with the fix. */
const seedSinceRange = (
  tour: DemoTourPayload = { ...TOUR, pushed: true, pushRefusal: "pushed" },
) => {
  const pushed = sinceReviewSession(tourSession(tour));
  seed({
    ...pushed,
    ranges: {
      [SINCE]: {
        from: "a".repeat(40),
        to: pushed.head,
        left: "a".repeat(40),
        files: [makeFile(TOUR.targets.fix.path, { additions: 3 })],
        churn: pushed.churn,
        baseline: "exact",
        resolution: "r",
        stamp: pushed.stamp,
        identity: "i",
        complete: true,
        mode: "shown",
      },
    },
  });
};

const nextShown = (): string | null =>
  document.querySelector("[data-demo-next]")?.getAttribute("data-demo-next") ?? null;
const nextButton = (): HTMLButtonElement | null =>
  document.querySelector<HTMLButtonElement>("[data-demo-next-run]");

const openChecklist = (): void => {
  fireEvent.click(document.querySelector("[data-demo-checklist-toggle]")!);
};

describe("DemoTour", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiState();
    resetUi({ pr: fixtureRef, routeSettled: true });
  });

  afterEach(() => {
    vi.mocked(setReviewed).mockClear();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("shows nothing for a change whose session carries no tour", () => {
    seed(makeSession());
    renderTour();
    expect(document.querySelector("[data-demo-tour]")).toBeNull();
  });

  it("shows nothing over a commit tab opened from the demo", () => {
    seed();
    useUi.setState({
      activeCommit: { repoPath: "octo/purr", oid: "c".repeat(40), tab: "commit-1" },
    });
    renderTour();
    expect(document.querySelector("[data-demo-tour]")).toBeNull();
  });

  it("names the scenario's language and the first step on a change as first opened", () => {
    seed();
    renderTour();
    expect(document.querySelector("[data-demo-language]")?.textContent).toBe("TypeScript demo");
    expect(document.querySelector("[data-demo-checklist-toggle]")?.textContent).toBe(
      `Tour 0 / ${TOUR_STEP_IDS.length}`,
    );
    expect(nextShown()).toBe("generated");
    expect(nextButton()?.textContent).toBe("Open claims.generated.ts");
  });

  it("speaks in the scenario's own names", () => {
    seed(tourSession(PYTHON_TOUR));
    renderTour();
    openChecklist();
    expect(document.querySelector("[data-demo-step='moved']")?.textContent).toContain(
      "verify_session_claims moved to validator.ts",
    );
    expect(document.querySelector("[data-demo-deeper='flow']")?.textContent).toContain(
      "Follow raw_token across files",
    );
  });

  describe("ticks a step off by what the review shows", () => {
    it("generated churn, once the session shows every generated file reviewed, and keeps it across a relaunch", async () => {
      seed();
      renderTour();
      expect(recordedSteps()).toEqual({});
      sessionAnswers(tourSession(TOUR, { reviewed: ["src/auth/claims.generated.ts"] }));
      await waitFor(() => expect(recordedSteps()).toEqual({ typescript: seen(["generated"]) }));
      expect(stepsIn(readGlobal().tourSteps ?? {})).toEqual({ typescript: seen(["generated"]) });
      expect(nextShown()).toBe("commit");
      expect(screen.getByRole("status").textContent).toBe(
        `Done step 1 of ${TOUR_STEP_IDS.length}: Check generated churn, then set it aside. 1 generated file reviewed, +120 −2.`,
      );
    });

    it("the moved code, never by opening the comparison", () => {
      seed();
      renderTour();
      act(() => {
        showMoveComparison({ change: fixtureRef.locator, commit: null });
      });
      expect(recordedSteps()).toEqual({});
    });

    it("the moved code, by the viewer's comment on its changed lines", async () => {
      seed(tourSession(), {
        ...emptyReview,
        threads: [
          makeThread({
            id: "mine",
            path: TOUR.targets.behaviorChange.path,
            line: TOUR.targets.behaviorChange.line,
            comments: [makeComment({ author: VIEWER, pending: true })],
          }),
        ],
      });
      renderTour();
      await waitFor(() => expect(recordedSteps()).toEqual({ typescript: seen(["moved"]) }));
    });

    it("the open threads, once one the tour asks about is resolved", async () => {
      seed(tourSession(), {
        ...emptyReview,
        threads: [makeThread({ id: "thread-open", isResolved: true })],
      });
      renderTour();
      await waitFor(() => expect(recordedSteps()).toEqual({ typescript: seen(["threads"]) }));
    });

    it("the batch review, once the viewer submitted one carrying comments", async () => {
      seed(tourSession(), {
        ...emptyReview,
        timeline: [
          makeTimelineReview({ actor: VIEWER, state: "COMMENTED", commentCount: 0 }),
          makeTimelineReview({ id: "r2", actor: VIEWER, state: "COMMENTED", commentCount: 3 }),
        ],
      });
      renderTour();
      await waitFor(() => expect(recordedSteps()).toEqual({ typescript: seen(["submit"]) }));
    });
  });

  describe("records only what the server confirmed", () => {
    afterEach(() => {
      resetPendingReview();
    });

    it("a mark shown while its write waits for an answer earns nothing, and nothing once refused", async () => {
      // The optimistic view: the generated file reads reviewed while the check is unanswered.
      const entry = {
        scope: "head",
        revs: { base: "base-sha", head: "head-sha" },
        headRevs: { base: "base-sha", head: "head-sha" },
        change: {
          kind: "check" as const,
          verdicts: new Map([["src/auth/claims.generated.ts", true]]),
        },
      };
      act(() => {
        addPending(fixtureRef, entry);
      });
      seed(tourSession(TOUR, { reviewed: ["src/auth/claims.generated.ts"] }));
      renderTour();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(recordedSteps()).toEqual({});
      // Refused: the entry is dropped as the session reads as the server has it.
      act(() => {
        removePending(fixtureRef, pendingFor(fixtureRef)[0]!);
        seedSession(queryClient, fixtureRef, tourSession());
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(recordedSteps()).toEqual({});
      // Confirmed by the server's own answer: recorded.
      sessionAnswers(tourSession(TOUR, { reviewed: ["src/auth/claims.generated.ts"] }));
      await waitFor(() => expect(recordedSteps()).toEqual({ typescript: seen(["generated"]) }));
    });

    it("a comment shown while its write is in flight earns nothing, and nothing once refused", async () => {
      let refuse!: (error: Error) => void;
      const written = runPrWrite(
        fixtureRef,
        () =>
          new Promise<never>((_resolve, reject) => {
            refuse = reject;
          }),
      ).catch(() => {});
      seed(tourSession(), {
        ...emptyReview,
        threads: [
          makeThread({
            id: "mine",
            path: TOUR.targets.behaviorChange.path,
            line: TOUR.targets.behaviorChange.line,
            comments: [makeComment({ author: VIEWER, pending: true })],
          }),
        ],
      });
      renderTour();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(recordedSteps()).toEqual({});
      // Refused: its rollback leaves no comment.
      act(() => {
        queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
      });
      await act(async () => {
        refuse(new Error("refused"));
        await written;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(recordedSteps()).toEqual({});
    });
  });

  describe("out of order", () => {
    it("ticks the since step from the range since the viewer's review, before any first-pass step", async () => {
      const pushed = sinceReviewSession(
        tourSession({ ...TOUR, pushed: true, pushRefusal: "pushed" }),
      );
      const since = `since:${"a".repeat(40)}`;
      // The viewer reads Since my review, where the range's view is loaded.
      useUi.setState({ scope: since });
      seed({
        ...pushed,
        ranges: {
          [since]: {
            from: "a".repeat(40),
            to: pushed.head,
            left: "a".repeat(40),
            files: [makeFile(TOUR.targets.fix.path, { additions: 3, reviewed: true })],
            churn: pushed.churn,
            baseline: "exact",
            resolution: "r",
            stamp: pushed.stamp,
            identity: "i",
            complete: true,
            mode: "shown",
          },
        },
      });
      renderTour();
      await waitFor(() => expect(recordedSteps()).toEqual({ typescript: seen(["push", "since"]) }));
      expect(nextShown()).toBe("generated");
    });

    it("ticks off whichever step the review shows done, and names the first one left", async () => {
      seed(tourSession(TOUR, { reviewed: ["package.json", "README.md"] }));
      renderTour();
      await waitFor(() => expect(recordedSteps()).toEqual({ typescript: seen(["context"]) }));
      expect(nextShown()).toBe("generated");
      expect(document.querySelector("[data-demo-checklist-toggle]")?.textContent).toBe(
        `Tour 1 / ${TOUR_STEP_IDS.length}`,
      );
    });

    it("offers what can be taken now before a step that waits for the push", () => {
      progress(allBut("since", "merge"));
      seed();
      renderTour();
      expect(nextShown()).toBe("merge");
      openChecklist();
      expect(document.querySelector("[data-demo-step-unavailable='since']")?.textContent).toBe(
        "This comes after the author's push.",
      );
      expect(
        document.querySelector<HTMLButtonElement>("[data-demo-step-run='since']")?.disabled,
      ).toBe(true);
    });

    it("merged before any push, the push says why it can't be taken, and offers nothing that does nothing", () => {
      progress(allBut("push", "since"));
      seed(tourSession({ ...TOUR, merged: true, pushRefusal: "merged" }));
      renderTour();
      expect(nextShown()).toBe("push");
      expect(nextButton()?.disabled).toBe(true);
      expect(document.querySelector("[data-demo-next='push']")?.textContent).toContain(
        "merged before the author pushed. Reset it",
      );
    });

    it("pushed and then reviewed at the new version, the since step still shows the fix to review", () => {
      progress(allBut("since"));
      seed(tourSession({ ...TOUR, pushed: true, pushRefusal: "pushed" }));
      renderTour();
      expect(nextShown()).toBe("since");
      expect(nextButton()?.textContent).toBe("Show the fix");
      expect(nextButton()?.disabled).toBe(false);
    });

    it("with no range since the viewer's review, shows the fix at head, not in the commit being read", async () => {
      progress(allBut("since"));
      seed(tourSession({ ...TOUR, pushed: true, pushRefusal: "pushed" }));
      // Reading a commit from before the push, which has no ttlStore.ts fix in it.
      useUi.setState({ scope: "c2".padEnd(40, "2") });
      renderTour();
      expect(nextButton()?.textContent).toBe("Show the fix");
      // The prompt says what its button does: there is no range to open.
      expect(document.querySelector("[data-demo-next='since']")?.textContent).toContain(
        "Show the fix in ttlStore.ts and review it.",
      );
      fireEvent.click(nextButton()!);
      await waitFor(() => expect(useUi.getState().scope).toBe("head"));
      await waitFor(() => expect(useUi.getState().path).toBe(TOUR.targets.fix.path));
    });

    it.each([
      ["the default context", 3, null],
      ["a saved 12-line context", 12, null],
      ["a saved full context", FULL_CONTEXT, null],
      ["an earlier jump's widening", 3, FULL_CONTEXT],
    ])(
      "with a range since the viewer's review, lands focused on the fix there, narrowed for the landing from %s",
      async (_, context, contextOverride) => {
        progress(allBut("since"));
        seedSinceRange();
        useUi.setState({ context, contextOverride });
        renderTour();
        expect(nextButton()?.textContent).toBe("Show the fix since your review");
        fireEvent.click(nextButton()!);
        await waitFor(() =>
          expect(useUi.getState().focusLine).toBe(`RIGHT:${TOUR.targets.fix.line}`),
        );
        expect(useUi.getState().scope).toBe(SINCE);
        expect(useUi.getState().path).toBe(TOUR.targets.fix.path);
        // A hunk at the narrowest context, so ⇧X has the function around it to show.
        expect(effectiveContext(useUi.getState())).toBe(CONTEXT_STEPS[0]);
        // The user's own context is kept.
        expect(useUi.getState().context).toBe(context);
      },
    );
  });

  describe("⇧X on the fix in Since my review", () => {
    const keyShown = () => document.querySelector("[data-demo-key]");

    const onFix = () => useUi.setState({ scope: SINCE, path: TOUR.targets.fix.path });

    it("says nothing of it before the user is on the fix, where it would act on another file", () => {
      progress(allBut("since"));
      seedSinceRange();
      useUi.setState({ scope: SINCE, path: TOUR.targets.movedTarget.path });
      renderTour();
      expect(keyShown()).toBeNull();
      // Nor r, which would mark the file in view, not the fix.
      expect(document.querySelector("[data-demo-next='since'] kbd")).toBeNull();
      expect(document.querySelector("[data-demo-next='since']")?.textContent).toContain(
        "Since my review shows only what changed after you reviewed.",
      );
    });

    it("on the fix, says the title and the key alone, the hint left to the checklist", () => {
      progress(allBut("since"));
      seedSinceRange();
      onFix();
      renderTour();
      const key = keyShown();
      expect(key?.getAttribute("data-demo-key")).toBe("pr.toggleHunkSymbol");
      expect(key?.getAttribute("data-demo-key-state")).toBe("expand");
      expect(key?.querySelector("kbd")?.textContent).toBe(shortcutText("pr.toggleHunkSymbol"));
      expect(key?.textContent).toContain("expands the function");
      const prompt = document.querySelector("[data-demo-next='since']")!;
      expect(prompt.firstElementChild?.textContent).toBe("Next: Check the fix in context");
      expect(key?.parentElement).toBe(prompt);
      expect(prompt.textContent).toBe(
        `Next: Check the fix in context${shortcutText("pr.toggleHunkSymbol")}expands the function`,
      );
      openChecklist();
      expect(document.querySelector("[data-demo-step='since']")?.textContent).toContain(
        "Since my review shows only what changed after you reviewed.",
      );
    });

    it.each([
      ["MacIntel", "⇧X"],
      ["Win32", "Shift+X"],
    ])("names Shift in the key on %s, never a bare X beside x for context", (platform, said) => {
      const shown = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      try {
        progress(allBut("since"));
        seedSinceRange();
        onFix();
        renderTour();
        expect(keyShown()?.textContent).toBe(`${said}expands the function`);
      } finally {
        shown.mockRestore();
      }
    });

    it("on the fix, its button marks the fix's file reviewed, and a second click before the answer keeps it marked", () => {
      progress(allBut("since"));
      seedSinceRange();
      onFix();
      renderTour();
      expect(nextButton()?.textContent).toBe("Mark file reviewed");
      fireEvent.click(nextButton()!);
      fireEvent.click(nextButton()!);
      expect(vi.mocked(setReviewed).mock.calls).toEqual([
        [TOUR.targets.fix.path, true],
        [TOUR.targets.fix.path, true],
      ]);
    });

    it("in the folder view, marks nothing once another file is the one in view", () => {
      progress(allBut("since"));
      seedSinceRange();
      onFix();
      useUi.setState({ dir: "src" });
      renderTour();
      expect(nextButton()?.textContent).toBe("Mark file reviewed");
      // Reading on into another file of the folder.
      act(() => useUi.setState({ path: TOUR.targets.movedTarget.path }));
      expect(keyShown()).toBeNull();
      expect(nextButton()?.textContent).toBe("Show the fix since your review");
      fireEvent.click(nextButton()!);
      expect(setReviewed).not.toHaveBeenCalled();
    });

    it("on the fix at a wider context, promises no ⇧X and offers to show it as a hunk again", async () => {
      progress(allBut("since"));
      seedSinceRange();
      useUi.setState({ scope: SINCE, path: TOUR.targets.fix.path, context: 12 });
      renderTour();
      expect(keyShown()).toBeNull();
      expect(nextButton()?.textContent).toBe("Show the fix since your review");
      fireEvent.click(nextButton()!);
      await waitFor(() => expect(keyShown()?.getAttribute("data-demo-key-state")).toBe("expand"));
      expect(nextButton()?.textContent).toBe("Mark file reviewed");
      expect(useUi.getState().context).toBe(12);
    });

    it("says the key folds the function once it is expanded there", () => {
      progress(allBut("since"));
      seedSinceRange();
      useUi.setState({
        scope: SINCE,
        path: TOUR.targets.fix.path,
        symbolView: { [TOUR.targets.fix.path]: { expanded: ["3:function:evict"], unfolded: [] } },
      });
      renderTour();
      expect(keyShown()?.getAttribute("data-demo-key-state")).toBe("collapse");
      expect(keyShown()?.textContent).toContain("folds the function");
      // At head the fix's file is added whole: nothing to promise there.
      act(() => useUi.setState({ scope: "head" }));
      expect(keyShown()).toBeNull();
    });

    it("promises nothing without a range since the viewer's review: at head the fix's file is added whole", async () => {
      progress(allBut("since"));
      seed(tourSession({ ...TOUR, pushed: true, pushRefusal: "pushed" }));
      useUi.setState({ context: 12 });
      renderTour();
      expect(keyShown()).toBeNull();
      openChecklist();
      expect(document.querySelector("[data-demo-deeper='fold']")).toBeNull();
      // Shown at head at the user's own context, never narrowed.
      fireEvent.click(document.querySelector("[data-demo-step-run='since']")!);
      await waitFor(() => expect(useUi.getState().path).toBe(TOUR.targets.fix.path));
      expect(useUi.getState().scope).toBe("head");
      expect(effectiveContext(useUi.getState())).toBe(12);
      expect(keyShown()).toBeNull();
      // There, the button marks the fix's file reviewed.
      expect(nextButton()?.textContent).toBe("Mark file reviewed");
      fireEvent.click(nextButton()!);
      expect(vi.mocked(setReviewed).mock.calls).toEqual([[TOUR.targets.fix.path, true]]);
    });

    it("promises nothing before the push, whatever range a review left", () => {
      seed(sinceReviewSession(tourSession()));
      renderTour();
      openChecklist();
      expect(document.querySelector("[data-demo-deeper='fold']")).toBeNull();
    });

    it("once the tour is done, offers it again under Go deeper, lands the same way, and shows the key on the fix", async () => {
      useUi.setState({
        tourSteps: {
          typescript: { change: fixtureRef.locator, steps: [...TOUR_STEP_IDS], evidence: {} },
        },
      });
      seedSinceRange({ ...TOUR, pushed: true, merged: true, pushRefusal: "merged" });
      renderTour();
      expect(document.querySelector("[data-demo-done]")).not.toBeNull();
      expect(keyShown()).toBeNull();
      openChecklist();
      const row = document.querySelector("[data-demo-deeper='fold']");
      expect(row?.textContent).toContain("Expand the function around the fix in ttlStore.ts");
      expect(row?.querySelector("kbd")?.textContent).toBe(shortcutText("pr.toggleHunkSymbol"));
      fireEvent.click(document.querySelector("[data-demo-deeper-run='fold']")!);
      await waitFor(() =>
        expect(useUi.getState().focusLine).toBe(`RIGHT:${TOUR.targets.fix.line}`),
      );
      expect(useUi.getState().scope).toBe(SINCE);
      expect(useUi.getState().path).toBe(TOUR.targets.fix.path);
      expect(effectiveContext(useUi.getState())).toBe(CONTEXT_STEPS[0]);
      expect(
        document.querySelector("[data-demo-done] [data-demo-key]")?.getAttribute("data-demo-key"),
      ).toBe("pr.toggleHunkSymbol");
    });
  });

  describe("runs each step through the app's own actions", () => {
    it("opens a commit with hand-written code to review that leaves the dependency and docs to their own step, then steps to its unreviewed hunks", () => {
      progress(["generated"]);
      seed();
      renderTour();
      expect(nextButton()?.textContent).toBe("Open a commit");
      fireEvent.click(nextButton()!);
      // The first commit carries package.json and README.md: reviewing it would take the
      // context step without its prompt.
      expect(useUi.getState().scope).toBe("c2".padEnd(40, "2"));
      expect(nextButton()?.textContent).toBe("Next unreviewed hunk");
    });

    it("opens the Review Inbox for the threads", () => {
      progress(["generated", "commit", "moved"]);
      seed();
      renderTour();
      fireEvent.click(nextButton()!);
      expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });
    });

    it("with nothing drafted, as after a note and a resolve, asks for a comment before the review", async () => {
      progress(allBut("submit", "push", "since", "merge"));
      seed();
      renderTour();
      expect(nextButton()?.textContent).toBe("Write a comment");
      expect(document.querySelector("[data-demo-next='submit']")?.textContent).toContain(
        "Comment on a line first",
      );
      fireEvent.click(nextButton()!);
      // The composer opens on the moved function, at head; the review bar waits for a draft.
      await waitFor(() =>
        expect(useUi.getState().composer).toMatchObject({
          path: TOUR.targets.movedTarget.path,
          side: "RIGHT",
          line: TOUR.targets.movedTarget.line,
        }),
      );
      expect(useUi.getState().scope).toBe("head");
      expect(useUi.getState().drawerOpen).toBe(false);
    });

    it("opens the review bar to send the drafted comments as one review", () => {
      progress(allBut("submit", "push", "since", "merge"));
      seed(tourSession(), {
        ...emptyReview,
        threads: [makeThread({ comments: [makeComment({ author: VIEWER, pending: true })] })],
      });
      renderTour();
      expect(nextButton()?.textContent).toBe("Open the review bar");
      expect(document.querySelector("[data-demo-next='submit']")?.textContent).toContain(
        "1 comment waits as a draft. Send it as one review",
      );
      fireEvent.click(nextButton()!);
      expect(useUi.getState().drawerOpen).toBe(true);
    });

    it("opens a deeper step's file in a split, and never counts it", () => {
      seed();
      renderTour();
      openChecklist();
      fireEvent.click(document.querySelector("[data-demo-deeper-run='split']")!);
      expect(recordedSteps()).toEqual({});
      expect(document.querySelector("[data-demo-checklist-toggle]")?.textContent).toBe(
        `Tour 0 / ${TOUR_STEP_IDS.length}`,
      );
    });

    it("shows blame on the moved code's changed lines, and never counts it", async () => {
      seed();
      renderTour();
      openChecklist();
      expect(document.querySelector("[data-demo-deeper='blame'] kbd")?.textContent).toBe(
        shortcutText("pr.toggleBlameGutter"),
      );
      fireEvent.click(document.querySelector("[data-demo-deeper-run='blame']")!);
      await waitFor(() => expect(useUi.getState().blameGutterOpen).toBe(true));
      expect(useUi.getState().path).toBe(TOUR.targets.behaviorChange.path);
      expect(useUi.getState().focusLine).toBe(`RIGHT:${TOUR.targets.behaviorChange.line}`);
      expect(recordedSteps()).toEqual({});
    });

    it("leaves the blame gutter open when it already is", async () => {
      useUi.setState({ blameGutterOpen: true });
      seed();
      renderTour();
      openChecklist();
      fireEvent.click(document.querySelector("[data-demo-deeper-run='blame']")!);
      await waitFor(() => expect(useUi.getState().path).toBe(TOUR.targets.behaviorChange.path));
      expect(useUi.getState().blameGutterOpen).toBe(true);
    });

    it("offers no definition peek where the scenario names none", () => {
      seed(tourSession({ ...TOUR, targets: { ...TOUR.targets, definition: null } }));
      renderTour();
      openChecklist();
      expect(document.querySelector("[data-demo-deeper='definition']")).toBeNull();
      expect(document.querySelector("[data-demo-deeper='flow']")).not.toBeNull();
    });
  });

  describe("says the keys that do each step", () => {
    it("marks and undoes by keyboard, and hides what is reviewed", () => {
      progress(["generated"]);
      seed();
      renderTour();
      const prompt = document.querySelector("[data-demo-next='commit']")?.textContent ?? "";
      expect(prompt).toContain(
        `${shortcutText("pr.nextUnreviewed")} goes to the next unreviewed hunk, ${shortcutText("pr.toggleHunkReviewed")} marks it, ${shortcutText("pr.undoReview")} undoes a mark. Hide reviewed files`,
      );
    });

    it("tells a comment for the author from a private note", () => {
      progress(["generated", "commit"]);
      seed();
      renderTour();
      expect(document.querySelector("[data-demo-next='moved']")?.textContent).toContain(
        `${shortcutText("pr.commentLine")} comments for the author, and ${shortcutText("pr.noteLine")} keeps a private note only you see.`,
      );
    });

    it("lets the author push before the drafts are sent, which wait through it for the review", () => {
      const drafted = {
        ...emptyReview,
        threads: [makeThread({ comments: [makeComment({ author: VIEWER, pending: true })] })],
      };
      progress(allBut("submit", "push", "since", "merge"));
      seed(tourSession(), drafted);
      const { unmount } = renderTour();
      // The review is next, and says the author may push first.
      expect(nextShown()).toBe("submit");
      expect(document.querySelector("[data-demo-next='submit']")?.textContent).toContain(
        "Send it as one review with a verdict, now or after the author pushes.",
      );
      openChecklist();
      expect(
        document.querySelector<HTMLButtonElement>("[data-demo-step-run='push']")?.disabled,
      ).toBe(false);
      unmount();
      // Pushed with the draft unsent: the review is next, and still sends it.
      progress(allBut("submit", "since", "merge"));
      seed(tourSession({ ...TOUR, pushed: true, pushRefusal: "pushed" }), drafted);
      renderTour();
      expect(nextShown()).toBe("submit");
      expect(document.querySelector("[data-demo-next='submit']")?.textContent).toContain(
        "1 comment waits as a draft. Send it as one review with a verdict.",
      );
      expect(nextButton()?.textContent).toBe("Open the review bar");
      expect(nextButton()?.disabled).toBe(false);
    });
  });

  describe("completion", () => {
    /** The tour done on a pushed and merged change, with what each step showed when done. */
    const completed = (evidence: Partial<Record<TourStepId, string>>) => {
      useUi.setState({
        tourSteps: {
          typescript: { change: fixtureRef.locator, steps: [...TOUR_STEP_IDS], evidence },
        },
      });
      seed(
        tourSession(
          { ...TOUR, pushed: true, merged: true, pushRefusal: "merged" },
          { reviewed: ["src/cache/ttlStore.ts", "src/auth/claims.generated.ts"] },
        ),
        { ...emptyReview, threads: [makeThread({ id: "thread-other" })] },
      );
      renderTour();
    };

    it("leads the recap with the marks kept through the rebase, and tells the tour's end from the review's", async () => {
      completed({
        push: "4 reviewed files kept their marks through the rebase. 1 file changed and needed another look",
      });
      const prompt = document.querySelector("[data-demo-done]")?.textContent ?? "";
      expect(prompt).toContain("Tour complete");
      expect(prompt).toContain("The review has 1 of 2 files reviewed and 1 thread open.");
      // The button it names reads Start over.
      expect(prompt).not.toContain("Reset");
      expect(document.querySelector("[data-demo-reset]")?.textContent).toBe("Start over");
      expect(document.querySelector("[data-demo-checklist-toggle]")?.textContent).toBe("Recap");
      openChecklist();
      expect(document.querySelector("[data-demo-recap-kept]")?.textContent).toBe(
        "4 reviewed files kept their marks through the rebase. 1 file changed and needed another look.",
      );
      expect(document.querySelector("[data-demo-recap-state]")?.textContent).toBe(
        "The tour is complete. The review has 1 of 2 files reviewed and 1 thread open.",
      );
      const recap = document.querySelector("[data-demo-checklist]")?.textContent ?? "";
      expect(recap).not.toMatch(/\b(faster|time saved|saved you|minutes|understood|learned)\b/i);
    });

    it("opens the recap at its top, not at the first button below the done rows", async () => {
      completed({});
      openChecklist();
      const head = document.querySelector("[data-demo-recap-state]")?.parentElement;
      await waitFor(() => expect(document.activeElement).toBe(head));
    });

    it("says each step as the review showed it when done, falling back to what it shows now", () => {
      completed({ context: "package.json and README.md reviewed" });
      openChecklist();
      const said = (id: TourStepId) =>
        document.querySelector(`[data-demo-step-evidence='${id}']`)?.textContent;
      // Unmarked since (the rebase took them): the step says what it showed then.
      expect(said("context")).toBe("package.json and README.md reviewed");
      // Recorded by an earlier build without what it showed: what the review shows now.
      expect(said("generated")).toBe("1 generated file reviewed, +120 −2");
      expect(said("merge")).toBe("Merged on this machine only");
      // Nothing recorded and nothing shown now.
      expect(said("threads")).toBe("Done");
    });

    it("records what a step showed when done, and keeps saying it once the review moves on", async () => {
      seed(tourSession(TOUR, { reviewed: ["package.json", "README.md"] }));
      renderTour();
      await waitFor(() =>
        expect(recordedSteps()).toEqual({
          typescript: {
            change: fixtureRef.locator,
            steps: ["context"],
            evidence: { context: "package.json and README.md reviewed" },
          },
        }),
      );
      sessionAnswers(tourSession());
      openChecklist();
      expect(document.querySelector("[data-demo-step-evidence='context']")?.textContent).toBe(
        "package.json and README.md reviewed",
      );
    });

    const PUSHED = { ...TOUR, pushed: true, pushRefusal: "pushed" as const };
    const pushEvidence = () => useUi.getState().tourSteps.typescript?.evidence.push;

    it("says the push kept the files reviewed before it, never the fix reviewed after it", async () => {
      seed(tourSession(TOUR, { reviewed: ["package.json", "README.md", "src/auth/validator.ts"] }));
      renderTour();
      await waitFor(() =>
        expect(readGlobal().tourSteps?.typescript?.reviewedBeforePush).toEqual({
          "package.json": "blob-package.json",
          "README.md": "blob-README.md",
          "src/auth/validator.ts": "blob-src/auth/validator.ts",
        }),
      );
      // The push rewrites validator.ts and the fix's ttlStore.ts; the fix is reviewed after it.
      const pushed = tourSession(PUSHED, {
        reviewed: ["package.json", "README.md", "src/cache/ttlStore.ts"],
      });
      const rewritten: readonly string[] = ["src/auth/validator.ts", "src/cache/ttlStore.ts"];
      sessionAnswers({
        ...pushed,
        headFiles: pushed.headFiles.map((file) =>
          rewritten.includes(file.path) ? { ...file, blob: `${file.blob}-pushed` } : file,
        ),
      });
      await waitFor(() =>
        expect(pushEvidence()).toBe(
          "2 reviewed files kept their marks through the rebase. 1 file changed and needed another look",
        ),
      );
    });

    it("says only that the author pushed when the tour first saw the change already pushed", async () => {
      seed(tourSession(PUSHED, { reviewed: ["package.json", "README.md"] }));
      renderTour();
      await waitFor(() => expect(pushEvidence()).toBe("The author rebased and pushed a fix"));
      // What is reviewed after the push is never taken as reviewed before it.
      expect(useUi.getState().tourSteps.typescript?.reviewedBeforePush).toBeUndefined();
    });
  });

  describe("each language's tour stands apart", () => {
    it("shows the progress of the session's own scenario, and records into it alone", async () => {
      useUi.setState({ tourSteps: { python: on(["generated", "commit"], "demo:local:python#1") } });
      seed(tourSession(TOUR, { reviewed: ["package.json", "README.md"] }));
      renderTour();
      await waitFor(() =>
        expect(recordedSteps()).toEqual({
          python: on(["generated", "commit"], "demo:local:python#1"),
          typescript: seen(["context"]),
        }),
      );
      expect(document.querySelector("[data-demo-checklist-toggle]")?.textContent).toBe(
        `Tour 1 / ${TOUR_STEP_IDS.length}`,
      );
    });

    it("a change made in the scenario's place, by a reset in another window, starts with no progress, and its first step replaces the old change's", async () => {
      // Progress made on the change a reset elsewhere replaced; the tab follows to this one.
      useUi.setState({
        tourSteps: {
          typescript: on(["generated", "commit", "moved"], "demo:local:sandbox#1"),
          python: on(["generated"], "demo:local:python#1"),
        },
      });
      seed(tourSession(TOUR, { reviewed: ["package.json", "README.md"] }));
      renderTour();
      await waitFor(() =>
        expect(recordedSteps()).toEqual({
          typescript: seen(["context"]),
          python: on(["generated"], "demo:local:python#1"),
        }),
      );
      expect(document.querySelector("[data-demo-checklist-toggle]")?.textContent).toBe(
        `Tour 1 / ${TOUR_STEP_IDS.length}`,
      );
      expect(nextShown()).toBe("generated");
    });

    it("reads an older purr's single list as no progress, and keeps each scenario's own", () => {
      resetUiState({ global: { tourSteps: ["marks", "commits"] } });
      expect(readGlobal().tourSteps).toBeUndefined();
      // Lists not tied to a change, as the first per-language build kept them.
      resetUiState({ global: { tourSteps: { python: ["moved"] } } });
      expect(readGlobal().tourSteps).toEqual({});
      resetUiState({
        global: {
          tourSteps: {
            python: { change: "demo:local:python#1", steps: ["moved", "marks", "moved"] },
            go: "x",
          },
        },
      });
      expect(readGlobal().tourSteps).toEqual({ python: on(["moved"], "demo:local:python#1") });
      resetUiState({
        global: {
          tourSteps: {
            python: {
              change: "demo:local:python#1",
              steps: ["moved"],
              evidence: { moved: "Note on validator.py:12", marks: "old", push: 3 },
            },
          },
        },
      });
      expect(readGlobal().tourSteps).toEqual({
        python: {
          change: "demo:local:python#1",
          steps: ["moved"],
          evidence: { moved: "Note on validator.py:12" },
        },
      });
    });
  });

  it("says Reset starts the demo and its tour over, the reviewer's marks included", async () => {
    seed();
    renderTour();
    fireEvent.mouseEnter(document.querySelector("[data-demo-reset]")!);
    const tip = await screen.findByText(/Start the demo and its tour over as first opened/);
    expect(tip.textContent).toContain("and your marks");
  });

  /**
   * A demo tab whose operation `name` answers through `answer`, the landing data through `landing`
   * (unreachable by default), every other read failing; its tour's progress is `steps`.
   */
  const demoOperation = (
    name: string,
    answer: (url: string) => Promise<unknown>,
    landing: () => Promise<unknown> = () => Promise.reject(new TypeError("Failed to fetch")),
    {
      steps = ["generated"],
      tour = TOUR,
    }: { steps?: readonly TourStepId[]; tour?: DemoTourPayload } = {},
  ) => {
    const demo = { ...fixtureRef, needsAccount: false };
    resetUi({ pr: demo, tabs: [demo], routeSettled: true });
    useUi.setState({ tourSteps: { [tour.scenario.id]: on(steps), other: OTHER_PROGRESS } });
    seed(tourSession(tour));
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.includes(`/demo/${name}`) || url.includes("/review/ops/")
        ? answer(url)
        : url.endsWith("/api/launch")
          ? landing()
          : Promise.reject(new TypeError("not in this test")),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };
  /** A reset's answer: the change it made in the demo's place. */
  const resetAnswer = () => ({ ok: true, replacedBy: MADE_BY_RESET.ref });
  const landingReads = (fetch: ReturnType<typeof demoOperation>): number =>
    fetch.mock.calls.filter(([url]) => url.endsWith("/api/launch")).length;
  const okJson = (body: unknown) =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  const RESET_TOAST = "The demo and its tour start over";

  it("pushes a new version through the change's declared operation", async () => {
    const fetch = demoOperation("push", () => okJson({ ok: true }), undefined, {
      steps: allBut("push", "since", "merge"),
    });
    renderTour();
    expect(nextButton()?.textContent).toBe("Push a new version");
    await act(async () => {
      fireEvent.click(nextButton()!);
    });
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            /^\/api\/pr\/L1\/demo\/push\?op=[^&]+&epoch=\d+$/.test(url) && init?.method === "POST",
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^The author pushed/));
  });

  it("merges the demo from the checklist, out of order, through the change's declared operation", async () => {
    const fetch = demoOperation("merge", () => okJson({ ok: true }));
    renderTour();
    openChecklist();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-step-run='merge']")!);
    });
    await waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([url, init]) =>
            /^\/api\/pr\/L1\/demo\/merge\?op=[^&]+&epoch=\d+$/.test(url) && init?.method === "POST",
        ),
      ).toBe(true),
    );
  });

  it("a merge whose answer is lost is looked up by its operation id, and reported merged", async () => {
    const fetch = demoOperation(
      "merge",
      (url) =>
        url.includes("/review/ops/")
          ? okJson({ status: "committed", receipt: { committed: 1 } })
          : Promise.reject(new TypeError("Failed to fetch")),
      undefined,
      { steps: allBut("merge") },
    );
    renderTour();
    await act(async () => {
      fireEvent.click(nextButton()!);
    });
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Merged/));
    const merge = fetch.mock.calls.find(([url]) => url.includes("/demo/merge"))?.[0];
    const op = /[?&]op=([^&]+)/.exec(merge ?? "")?.[1];
    expect(op).toBeDefined();
    expect(fetch.mock.calls.some(([url]) => url.includes(`/review/ops/${op}?epoch=`))).toBe(true);
    // Sent once: the lookup answered it, nothing ran it again.
    expect(fetch.mock.calls.filter(([url]) => url.includes("/demo/merge"))).toHaveLength(1);
  });

  it("a merge that ends while another tab is shown leaves that tab's inspector as it was", async () => {
    let answerMerge!: () => void;
    demoOperation(
      "merge",
      () =>
        new Promise((resolve) => {
          answerMerge = () =>
            resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
        }),
      undefined,
      { steps: allBut("merge") },
    );
    renderTour();
    await act(async () => {
      fireEvent.click(nextButton()!);
    });
    await waitFor(() => expect(answerMerge).toBeDefined());
    // The user moves to a GitHub PR's tab while the merge runs.
    act(() => {
      useUi.setState({
        pr: { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 },
        inspector: { open: true, tab: "inbox" },
      });
    });
    await act(async () => {
      answerMerge();
    });
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Merged/));
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });
  });

  it("the tour follows the reset: the demo's tab shows the change made in its place, the retired one's closed, its tour started over and no other's, with no landing data read", async () => {
    const fetch = demoOperation("reset", () => okJson(resetAnswer()));
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(useUi.getState().toast?.message).toBe(RESET_TOAST));
    expect(useUi.getState().pr?.locator).toBe(MADE_BY_RESET.ref.locator);
    expect(useUi.getState().tabs.map((tab) => tab.locator)).toEqual([MADE_BY_RESET.ref.locator]);
    expect(recordedSteps()).toEqual({ other: OTHER_PROGRESS });
    expect(readGlobal().tourSteps).toEqual({ other: OTHER_PROGRESS });
    // Offline but for the reset itself: its answer named the change, so nothing else was asked.
    expect(landingReads(fetch)).toBe(0);
  });

  it("a reset whose answer is lost is looked up, and the tour follows the change its receipt names", async () => {
    demoOperation("reset", (url) =>
      url.includes("/review/ops/")
        ? okJson({
            status: "committed",
            receipt: { committed: 1, replacedBy: MADE_BY_RESET.ref },
          })
        : Promise.reject(new TypeError("Failed to fetch")),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(useUi.getState().pr?.locator).toBe(MADE_BY_RESET.ref.locator));
  });

  it("a reset whose answer names no change opens its own language's offer, not the first one", async () => {
    const fetch = demoOperation(
      "reset",
      () => okJson({ ok: true }),
      () => okJson(launchAnswer({ localChanges: [MADE_BY_RESET, PYTHON_RESET] })),
      { tour: PYTHON_TOUR },
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(useUi.getState().pr?.locator).toBe(PYTHON_RESET.ref.locator));
    expect(landingReads(fetch)).toBe(1);
    expect(useUi.getState().tabs.map((tab) => tab.locator)).not.toContain(
      MADE_BY_RESET.ref.locator,
    );
  });

  it("a reset whose answer names no change asks the landing data, and decides where it opens once that answers", async () => {
    let answerLanding!: () => void;
    const fetch = demoOperation(
      "reset",
      () => okJson({ ok: true }),
      () =>
        new Promise((resolve) => {
          answerLanding = () =>
            resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve(launchAnswer({ localChanges: [MADE_BY_RESET] })),
            });
        }),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(landingReads(fetch)).toBe(1));
    // The user moves to a GitHub PR's tab while the landing data is read.
    const other = { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 };
    act(() => {
      useUi.setState((state) => ({ pr: other, tabs: [...state.tabs, other] }));
    });
    await act(async () => {
      answerLanding();
    });
    await waitFor(() =>
      expect(useUi.getState().tabs.map((tab) => tab.locator)).toContain(MADE_BY_RESET.ref.locator),
    );
    expect(useUi.getState().pr?.locator).toBe(other.locator);
  });

  it("a reset that ends while another tab is shown opens the new demo in the background, and leaves that tab as it was", async () => {
    let answerReset!: () => void;
    demoOperation(
      "reset",
      () =>
        new Promise((resolve) => {
          answerReset = () =>
            resolve({ ok: true, status: 200, json: () => Promise.resolve(resetAnswer()) });
        }),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(answerReset).toBeDefined());
    const other = { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 };
    act(() => {
      useUi.setState((state) => ({
        pr: other,
        tabs: [...state.tabs, other],
        scope: "since:abc1234",
      }));
    });
    await act(async () => {
      answerReset();
    });
    await waitFor(() => expect(useUi.getState().toast?.message).toBe(RESET_TOAST));
    expect(useUi.getState().pr?.locator).toBe(other.locator);
    expect(useUi.getState().scope).toBe("since:abc1234");
    expect(useUi.getState().tabs.map((tab) => tab.locator)).toEqual([
      other.locator,
      MADE_BY_RESET.ref.locator,
    ]);
  });

  it("a reset whose change a newer reset replaced before it opened follows to the one offered now, both older tabs closed", async () => {
    const replaced = (status: number, body: unknown) =>
      Promise.resolve({
        ok: status < 400,
        status,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    const fetch = demoOperation(
      "reset",
      () => okJson(resetAnswer()),
      () => okJson(launchAnswer({ localChanges: [MADE_BY_NEWER_RESET] })),
    );
    const answerReset = fetch.getMockImplementation()!;
    // The opened tab's session answers once the test has seen that tab shown.
    let refuse!: () => void;
    const refused = new Promise<void>((resolve) => {
      refuse = resolve;
    });
    fetch.mockImplementation((url: string, init?: RequestInit) =>
      url.includes(encodeURIComponent(MADE_BY_RESET.ref.locator)) && url.includes("/session")
        ? refused.then(() =>
            replaced(404, { error: "demo serves no change", code: "unserved-change" }),
          )
        : answerReset(url, init),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(useUi.getState().pr?.locator).toBe(MADE_BY_RESET.ref.locator));
    // What the opened tab reads first: another window's reset replaced it meanwhile.
    refuse();
    await queryClient.fetchQuery(sessionQuery(MADE_BY_RESET.ref)).catch(() => {});
    await waitFor(() => expect(useUi.getState().pr?.locator).toBe(MADE_BY_NEWER_RESET.ref.locator));
    expect(useUi.getState().tabs.map((tab) => tab.locator)).toEqual([
      MADE_BY_NEWER_RESET.ref.locator,
    ]);
  });

  /** Opens a commit tab over the demo's review, as activating one does: the change stays routed. */
  const openCommitTab = (): void => {
    act(() => {
      useUi.setState({
        activeCommit: { repoPath: "octo/purr", oid: "c".repeat(40), tab: "commit-1" },
        inspector: { open: true, tab: "inbox" },
        scope: "since:abc1234",
      });
    });
  };

  it("a merge that ends while a commit tab is shown over the demo leaves that view as it was", async () => {
    let answerMerge!: () => void;
    demoOperation(
      "merge",
      () =>
        new Promise((resolve) => {
          answerMerge = () =>
            resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
        }),
      undefined,
      { steps: allBut("merge") },
    );
    renderTour();
    await act(async () => {
      fireEvent.click(nextButton()!);
    });
    await waitFor(() => expect(answerMerge).toBeDefined());
    openCommitTab();
    await act(async () => {
      answerMerge();
    });
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Merged/));
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });
  });

  it("a reset that ends while a commit tab is shown over the demo leaves that commit tab shown", async () => {
    let answerReset!: () => void;
    demoOperation(
      "reset",
      () =>
        new Promise((resolve) => {
          answerReset = () =>
            resolve({ ok: true, status: 200, json: () => Promise.resolve(resetAnswer()) });
        }),
    );
    renderTour();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-demo-reset]")!);
    });
    await waitFor(() => expect(answerReset).toBeDefined());
    openCommitTab();
    await act(async () => {
      answerReset();
    });
    await waitFor(() => expect(useUi.getState().toast?.message).toBe(RESET_TOAST));
    // The commit tab stays as it was, over the retired change; the new one opens beside it.
    expect(useUi.getState().activeCommit?.oid).toBe("c".repeat(40));
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "inbox" });
    expect(useUi.getState().scope).toBe("since:abc1234");
    expect(useUi.getState().tabs.map((tab) => tab.locator)).toEqual([
      fixtureRef.locator,
      MADE_BY_RESET.ref.locator,
    ]);
  });
});

/** Another scenario's progress, which a reset of this one leaves alone. */
const OTHER_PROGRESS = on(["generated"], "demo:local:other#1");

/** The change a reset makes in the TypeScript demo's place, as the landing data then offers it. */
const MADE_BY_RESET: LocalChangeOfferPayload = {
  ref: { ...fixtureRef, locator: "demo:local:sandbox#2", number: 2, needsAccount: false },
  title: "Cache verified session tokens with bounded TTL",
  tour: true,
  scenario: TOUR.scenario,
};

/** The change a newer reset, from another window, made in place of `MADE_BY_RESET`'s. */
const MADE_BY_NEWER_RESET: LocalChangeOfferPayload = {
  ...MADE_BY_RESET,
  ref: { ...MADE_BY_RESET.ref, locator: "demo:local:sandbox#3", number: 3 },
};

/** The change a reset makes in the Python demo's place. */
const PYTHON_RESET: LocalChangeOfferPayload = {
  ref: { ...fixtureRef, locator: "demo:local:python#2", number: 2, needsAccount: false },
  title: "Cache verified session tokens with bounded TTL",
  tour: true,
  scenario: PYTHON_TOUR.scenario,
};
