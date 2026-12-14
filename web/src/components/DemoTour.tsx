// The demo's guided tour: a strip above the review that names the next thing to try, a checklist
// of every step, and the demo's own operations (push a new version, reset, close). It shows over
// the review of a change whose session carries the tour (`demoTourOf`), never over a commit tab
// opened from it, and ticks a step off when the review shows the user did it, through the same
// controls and shortcuts as any change.

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  DEMO_PROVIDER,
  type DemoOperation,
  type DemoTourPayload,
  type SessionPayload,
} from "@purr/api-types";
import { Check, ChevronDown, ChevronUp, GitBranch, GitMerge, RotateCcw } from "lucide-react";
import { css, cva } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";

import {
  Badge,
  Button,
  Kbd,
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverRoot,
  PopoverTrigger,
  Text,
  Tooltip,
} from "@/ui";
import {
  failureToast,
  runProviderOperation,
  sendProviderOperation,
  switchScope,
  toggleReviewed,
} from "../actions.ts";
import { demoTourOf, TOUR_STEP_IDS, type TourStepId } from "../lib/demoTour.ts";
import type { PrTab } from "../lib/prRef.ts";
import { sinceScopeOf, type SessionWithRanges } from "../lib/scope.ts";
import { shortcutText, type ShortcutId } from "../lib/shortcuts.ts";
import { useNotes } from "../queries/notes.ts";
import { useReview } from "../queries/review.ts";
import { useSession, useSessionFlag } from "../queries/session.ts";
import { jump, navigateUnreviewed } from "../reviewNavigation.ts";
import {
  clearTourSteps,
  closeTab,
  openRabbitHole,
  recordTourStep,
  setInspectorTab,
  toast,
  toggleBlameGutter,
  useUi,
} from "../store.ts";
import { currentTourChange, replaceTourChange, reviewShown } from "../tourChange.ts";

type StepGroupId = "core" | "feedback" | "intel";

const STEP_GROUPS: readonly { id: StepGroupId; label: string }[] = [
  { id: "core", label: "Review & new versions" },
  { id: "feedback", label: "Feedback & moved code" },
  { id: "intel", label: "Code intelligence & merge" },
];

interface StepContext {
  readonly tour: DemoTourPayload;
  readonly path: string | null;
  readonly focusLine: string | null;
  /** Whether the change has a "Since my review" range to open. */
  readonly sinceReview: boolean;
}

interface TourStep {
  readonly id: TourStepId;
  readonly group: StepGroupId;
  readonly title: string;
  /** One line for the strip. */
  readonly hint: string;
  /** What the checklist says about it. */
  readonly summary: string;
  readonly shortcuts: readonly ShortcutId[];
  readonly action: (context: StepContext) => string;
  /** Why the step cannot be taken in the change's present state, when it cannot. */
  readonly unavailable?: (context: StepContext) => string | null;
}

const TOUR_STEPS: Readonly<Record<TourStepId, TourStep>> = {
  marks: {
    id: "marks",
    group: "core",
    title: "Mark what you reviewed",
    hint: "Jump to an unreviewed hunk, mark it reviewed, and try undo.",
    summary:
      "Jump to an unreviewed hunk, mark a file or hunk reviewed, and undo it. A mark belongs to the exact contents you read.",
    shortcuts: ["pr.nextUnreviewed", "pr.toggleReviewed", "pr.undoReview"],
    action: ({ focusLine }) => (focusLine === null ? "Jump to unreviewed" : "Mark file reviewed"),
  },
  commits: {
    id: "commits",
    group: "core",
    title: "Step commit by commit",
    hint: "Read one commit at a time; your marks stay with the contents.",
    summary:
      "Walk the commits one at a time from the left rail. Files you marked at the head stay reviewed in every view.",
    shortcuts: ["pr.prevScope", "pr.nextScope"],
    action: () => "Open the first commit",
  },
  rebase: {
    id: "rebase",
    group: "core",
    title: "Review a new version",
    hint: "The author rebases onto a newer main and adds a fix; open Since my review.",
    summary:
      "The author rebases every commit onto a newer main and pushes a fix. Files they did not touch keep your marks, and Since my review shows only the fix.",
    shortcuts: ["pr.nextUnreviewed"],
    action: ({ tour }) => (tour.pushed ? "Open Since my review" : "Push a new version"),
    // From what the change says: merged with no push, it takes none; pushed with nothing since the
    // viewer's last review (they reviewed the new version), there is no range to open.
    unavailable: ({ tour, sinceReview }) => {
      if (!tour.pushed) {
        return tour.pushRefusal === null
          ? null
          : "The demo was merged before a new version was pushed. Reset it to try this step.";
      }
      return sinceReview
        ? null
        : "Your last review is of the new version, so nothing came after it. Reset the demo to try this step.";
    },
  },
  inbox: {
    id: "inbox",
    group: "feedback",
    title: "Work through the open threads",
    hint: "Resolve or answer an open thread in the Review Inbox, or add a private note.",
    summary:
      "Take the unresolved threads as a queue: resolve or answer each in one stroke, or leave yourself a private note on a line.",
    shortcuts: ["pr.toggleInbox", "inbox.resolve", "pr.noteLine"],
    action: () => "Open Review Inbox",
  },
  moved: {
    id: "moved",
    group: "feedback",
    title: "Compare moved code",
    hint: "Find verifySessionClaims where it moved, and compare it with where it came from.",
    summary:
      "verifySessionClaims moved to another file and changed on the way. Its moved banner compares the two side by side.",
    shortcuts: ["pr.changedSymbols"],
    action: () => "Show the moved function",
  },
  intel: {
    id: "intel",
    group: "intel",
    title: "Blame and definitions, offline",
    hint: "Turn on the blame gutter, or peek a symbol's definition.",
    summary:
      "Every line's age and author in the gutter, and any symbol's definition in place, read from the local clone.",
    shortcuts: ["pr.toggleBlameGutter", "pr.definitionPeek"],
    action: () => "Turn on blame",
  },
  flow: {
    id: "flow",
    group: "intel",
    title: "Follow a value across files",
    hint: "Follow rawToken from the request header through the cache and the validator.",
    summary:
      "Follow rawToken from the Authorization header into readCached, verifySessionClaims and writeCached without losing your place.",
    shortcuts: ["pr.rabbitHole"],
    action: () => "Follow rawToken",
  },
  merge: {
    id: "merge",
    group: "intel",
    title: "Merge",
    hint: "Merge the demo, then read it in the Conversation pane.",
    summary:
      "Merge (demo) records the change as merged on this machine: no commit is made and nothing leaves it. The header and the conversation show it merged.",
    shortcuts: [],
    action: () => "Merge (demo)",
  },
};

const OPERATION_FAILED: Readonly<Record<DemoOperation, string>> = {
  push: "Push failed",
  merge: "Merge failed",
  reset: "Reset failed",
};

/** The operation a step's own button runs, where it runs one. */
const STEP_OPERATION: Partial<Readonly<Record<TourStepId, DemoOperation>>> = {
  rebase: "push",
  merge: "merge",
};

/* ------------------------------------------------------------------- styles */

const tourClass = css({
  display: "flex",
  flexDirection: "column",
  flex: "none",
  background: "[color-mix(in srgb, {colors.primary} 7%, {colors.bg.sunken})]",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
});

const barClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "3",
  paddingBlock: "2",
  paddingInline: "4.5",
  minHeight: "[36px]",
});

const leadClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2.5",
  minWidth: "[0]",
  flex: "[1]",
  overflow: "hidden",
});

const countClass = css({
  fontVariantNumeric: "tabular-nums",
});

const promptClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
  fontSize: "caption",
  color: "text",
  overflow: "hidden",
});

const promptTitleClass = css({
  fontWeight: "semibold",
  whiteSpace: "nowrap",
  flex: "none",
});

const promptHintClass = css({
  color: "text.muted",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

const kbdsClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  flex: "none",
});

const actionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flex: "none",
});

const checklistClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3.5",
  width: "[min(640px, calc(100vw - 24px))]",
  maxHeight: "[min(560px, calc(100vh - 96px))]",
  overflowY: "auto",
  padding: "4",
});

const checklistHeadClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "3",
  paddingBottom: "2.5",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
});

const groupClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1.5",
});

const groupLabelClass = css({
  fontSize: "small",
  fontWeight: "semibold",
  color: "text.muted",
  paddingInline: "1",
});

const stepRowRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "3",
    paddingBlock: "2.5",
    paddingInline: "3",
    borderRadius: "card",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "hairline",
    background: "bg",
  },
  variants: {
    state: {
      pending: {},
      current: { borderColor: "accent" },
      done: { background: "bg.sunken" },
    },
  },
  defaultVariants: { state: "pending" },
});

const stepLeadClass = css({
  display: "flex",
  alignItems: "flex-start",
  gap: "2.5",
  minWidth: "[0]",
  flex: "[1]",
});

const stepNumberRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "[18px]",
    height: "[18px]",
    borderRadius: "xs",
    fontSize: "small",
    fontWeight: "semibold",
    fontVariantNumeric: "tabular-nums",
    flex: "none",
    // oxlint-disable-next-line @pandacss/no-margin-properties -- optical alignment with the 13px title line
    marginTop: "px",
  },
  variants: {
    done: {
      true: { background: "commentPin.bg", color: "commentPin.fg" },
      false: {
        background: "control.bg",
        color: "text.muted",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "hairline",
      },
    },
  },
  defaultVariants: { done: false },
});

const stepTextClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  minWidth: "[0]",
  flex: "[1]",
});

const stepTitleClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flexWrap: "wrap",
});

/* -------------------------------------------------------------- what's done */

/** The steps the review shows the user has done, from what the change and the view say. */
const stepsShownDone = (
  tour: DemoTourPayload,
  session: SessionWithRanges,
  view: {
    scope: string;
    blameGutterOpen: boolean;
    rabbitHoleOpen: boolean;
    comparingMoves: boolean;
    threads: readonly { id: string; isResolved: boolean; comments: readonly unknown[] }[];
    notes: number;
  },
): TourStepId[] => {
  const done: TourStepId[] = [];
  if (session.summary.reviewed > 0 || session.summary.size.reviewed > 0) done.push("marks");
  const sinceScope = view.scope.startsWith("since:");
  if (view.scope !== "head" && !sinceScope) done.push("commits");
  if (tour.pushed && sinceScope) done.push("rebase");
  const worked = view.threads.some(
    (thread) =>
      tour.targets.inboxThreads.includes(thread.id) &&
      (thread.isResolved || thread.comments.length > 1),
  );
  if (worked || view.notes > 0) done.push("inbox");
  if (view.comparingMoves) done.push("moved");
  if (view.blameGutterOpen) done.push("intel");
  if (view.rabbitHoleOpen) done.push("flow");
  if (tour.merged) done.push("merge");
  return done;
};

/* ----------------------------------------------------------------- the strip */

const carriesTour = (session: SessionPayload): boolean => demoTourOf(session) !== null;

/**
 * Resets the demo: its provider makes a new change in place of `pr`'s, which it no longer serves,
 * and answers its ref (asked of the landing data only when the answer names none). Where it
 * opens is decided once that is known, from what is shown then: in the old one's place when its
 * review is what the user sees, its tab closed; otherwise in the background, the old tab closed
 * when that leaves what is shown alone, and kept, showing its change gone, under a commit tab
 * opened over it (`replaceTourChange`). A newer reset that replaced that change meanwhile is
 * followed the same way (`useTourFollow`).
 */
const resetDemo = async (pr: PrTab): Promise<void> => {
  const { replacedBy } = await sendProviderOperation(pr, DEMO_PROVIDER, "reset");
  const next = replacedBy ?? (await currentTourChange(pr.locator));
  if (next !== undefined) replaceTourChange(pr, next, reviewShown(pr.locator));
};

export const DemoTour = (): ReactNode => {
  const carries = useSessionFlag(carriesTour);
  // Over the change's own review only: a commit tab keeps the change routed, but shows another view.
  const onReview = useUi((state) => state.activeCommit === null && state.pr !== null);
  return carries && onReview ? <DemoTourShown /> : null;
};

const DemoTourShown = (): ReactNode => {
  const session = useSession().data;
  const pr = useUi((state) => state.pr);
  const tour = demoTourOf(session);
  return session !== undefined && pr !== null && tour !== null ? (
    <DemoTourBar session={session} tour={tour} pr={pr} />
  ) : null;
};

const DemoTourBar = ({
  session,
  tour,
  pr,
}: {
  session: SessionWithRanges;
  tour: DemoTourPayload;
  pr: PrTab;
}): ReactNode => {
  const path = useUi((state) => state.path);
  const focusLine = useUi((state) => state.focusLine);
  const scope = useUi((state) => state.scope);
  const blameGutterOpen = useUi((state) => state.blameGutterOpen);
  const rabbitHoleOpen = useUi((state) => state.rabbitHole !== null);
  const doneSteps = useUi((state) => state.tourSteps);
  const threads = useReview().data?.threads;
  const notes = useNotes().data?.notes.length ?? 0;
  // A moved-code comparison of this change's review is open (not of a commit tab over it).
  const comparingMoves = useUi(
    (state) =>
      state.moveComparisonOpen?.change === pr.locator && state.moveComparisonOpen.commit === null,
  );
  const [checklistOpen, setChecklistOpen] = useState(false);
  const [busy, setBusy] = useState<DemoOperation | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const announced = useRef(doneSteps.length);

  // A step the review shows done is recorded once, and stays done across relaunches.
  useEffect(() => {
    for (const id of stepsShownDone(tour, session, {
      scope,
      blameGutterOpen,
      rabbitHoleOpen,
      comparingMoves,
      threads: threads ?? [],
      notes,
    })) {
      recordTourStep(id);
    }
  }, [tour, session, scope, blameGutterOpen, rabbitHoleOpen, comparingMoves, threads, notes]);

  useEffect(() => {
    if (doneSteps.length > announced.current) {
      const latest = doneSteps[doneSteps.length - 1];
      if (latest !== undefined) {
        setAnnouncement(
          `Done step ${doneSteps.length} of ${TOUR_STEP_IDS.length}: ${TOUR_STEPS[latest].title}.`,
        );
      }
    }
    announced.current = doneSteps.length;
  }, [doneSteps]);

  const done = new Set<TourStepId>(doneSteps);
  const doneCount = TOUR_STEP_IDS.filter((id) => done.has(id)).length;
  const allDone = doneCount === TOUR_STEP_IDS.length;
  const next = TOUR_STEPS[TOUR_STEP_IDS.find((id) => !done.has(id)) ?? "merge"];
  const context: StepContext = {
    tour,
    path,
    focusLine,
    sinceReview: sinceScopeOf(session) !== null,
  };
  const nextUnavailable = next.unavailable?.(context) ?? null;

  const operate = async (name: DemoOperation): Promise<void> => {
    setBusy(name);
    try {
      if (name === "reset") {
        await resetDemo(pr);
        if (allDone) clearTourSteps();
        toast(
          allDone ? "The demo and the tour start over" : "The demo is back to its first version",
        );
        return;
      }
      await runProviderOperation(pr, DEMO_PROVIDER, name);
      // The view it moves is the demo's review: another tab, or a commit tab opened over the
      // demo's, the user switched to meanwhile keeps its own inspector and scope.
      if (name === "push") {
        toast("The author pushed a new version: files they didn't touch stay reviewed");
      } else {
        if (reviewShown(pr.locator)) setInspectorTab("convo");
        toast("Merged — recorded on this machine only; no commit was made");
      }
    } catch (error) {
      failureToast(OPERATION_FAILED[name], error);
    } finally {
      setBusy(null);
    }
  };

  const run = (id: TourStepId): void => {
    setChecklistOpen(false);
    runStep(id, pr, session, tour, operate);
  };

  return (
    <section data-demo-tour="" className={tourClass} aria-label="Demo tour">
      <div role="status" aria-live="polite" className={visuallyHidden()}>
        {announcement}
      </div>
      <div className={barClass}>
        <div className={leadClass}>
          <Tooltip content="A change that lives only on this machine: marks, comments, pushes and merges never reach GitHub.">
            <Badge tone="accent" size="sm">
              Demo
            </Badge>
          </Tooltip>
          <PopoverRoot open={checklistOpen} onOpenChange={setChecklistOpen}>
            <PopoverTrigger
              render={
                <Button size="sm" variant="default" data-demo-checklist-toggle="">
                  {allDone && <Check size={12} aria-hidden="true" />}
                  <span className={countClass}>
                    {allDone
                      ? `${doneCount} / ${TOUR_STEP_IDS.length} done`
                      : `Tour ${doneCount} / ${TOUR_STEP_IDS.length}`}
                  </span>
                  {checklistOpen ? (
                    <ChevronUp size={13} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={13} aria-hidden="true" />
                  )}
                </Button>
              }
            />
            <PopoverPortal>
              <PopoverPositioner align="start" sideOffset={6} collisionPadding={12}>
                <PopoverPopup
                  data-demo-checklist=""
                  className={checklistClass}
                  aria-label="Tour checklist"
                >
                  <div className={checklistHeadClass}>
                    <Text size="caption" tone="muted">
                      Take the steps in any order. Each one ticks off when you do it, with the usual
                      shortcuts and controls.
                    </Text>
                    {doneCount > 0 && (
                      <Button size="sm" variant="ghost" onClick={clearTourSteps}>
                        Clear ticks
                      </Button>
                    )}
                  </div>
                  {STEP_GROUPS.map((group) => (
                    <div key={group.id} className={groupClass}>
                      <div className={groupLabelClass}>{group.label}</div>
                      <div className={groupClass} role="list" aria-label={group.label}>
                        {TOUR_STEP_IDS.filter((id) => TOUR_STEPS[id].group === group.id).map(
                          (id) => {
                            const step = TOUR_STEPS[id];
                            const isDone = done.has(id);
                            const isNext = !allDone && next.id === id;
                            const unavailable = isDone
                              ? null
                              : (step.unavailable?.(context) ?? null);
                            return (
                              <div
                                key={id}
                                role="listitem"
                                data-demo-step={id}
                                data-demo-step-done={isDone ? "true" : "false"}
                                className={stepRowRecipe({
                                  state: isDone ? "done" : isNext ? "current" : "pending",
                                })}
                              >
                                <div className={stepLeadClass}>
                                  <span
                                    className={stepNumberRecipe({ done: isDone })}
                                    aria-hidden="true"
                                  >
                                    {isDone ? (
                                      <Check size={11} strokeWidth={2.5} />
                                    ) : (
                                      TOUR_STEP_IDS.indexOf(id) + 1
                                    )}
                                  </span>
                                  <div className={stepTextClass}>
                                    <div className={stepTitleClass}>
                                      <Text size="caption" weight="semibold">
                                        {step.title}
                                      </Text>
                                      <Shortcuts ids={step.shortcuts} />
                                    </div>
                                    <Text size="caption" tone="muted">
                                      {step.summary}
                                    </Text>
                                    {unavailable !== null && (
                                      <Text size="caption" data-demo-step-unavailable={id}>
                                        {unavailable}
                                      </Text>
                                    )}
                                  </div>
                                </div>
                                <Button
                                  size="sm"
                                  variant={isNext ? "primary" : "default"}
                                  data-demo-step-run={id}
                                  disabled={busy !== null || unavailable !== null}
                                  onClick={() => run(id)}
                                >
                                  {step.action(context)}
                                </Button>
                              </div>
                            );
                          },
                        )}
                      </div>
                    </div>
                  ))}
                </PopoverPopup>
              </PopoverPositioner>
            </PopoverPortal>
          </PopoverRoot>
          {allDone ? (
            <span className={promptClass} data-demo-done="">
              <span className={promptTitleClass}>Every step done</span>
              <span className={promptHintClass}>
                Keep trying things, start over with Reset, or open your own pull requests.
              </span>
            </span>
          ) : (
            <span className={promptClass} data-demo-next={next.id}>
              <span className={promptTitleClass}>Next: {next.title}</span>
              <Tooltip content={next.summary}>
                <span className={promptHintClass}>{nextUnavailable ?? next.hint}</span>
              </Tooltip>
              <Shortcuts ids={next.shortcuts} />
            </span>
          )}
        </div>
        <div className={actionsClass}>
          {!allDone && (
            <Button
              size="sm"
              variant="primary"
              data-demo-next-run={next.id}
              aria-busy={busy !== null && busy === STEP_OPERATION[next.id]}
              disabled={busy !== null || nextUnavailable !== null}
              onClick={() => run(next.id)}
            >
              {next.action(context)}
            </Button>
          )}
          {tour.pushRefusal === null && done.has("marks") && next.id !== "rebase" && (
            <Tooltip content="Main moves on, the author rebases all three commits onto it and pushes a fourth with a fix">
              <Button
                size="sm"
                variant="ghost"
                data-demo-push=""
                aria-busy={busy === "push"}
                disabled={busy !== null}
                onClick={() => void operate("push")}
              >
                <GitBranch size={13} aria-hidden="true" />
                Push a new version
              </Button>
            </Tooltip>
          )}
          {!tour.merged && next.id !== "merge" && (
            <Tooltip content="Record the demo as merged on this machine: no commit is made, nothing leaves it">
              <Button
                size="sm"
                variant="ghost"
                data-demo-merge=""
                aria-busy={busy === "merge"}
                disabled={busy !== null}
                onClick={() => void operate("merge")}
              >
                <GitMerge size={13} aria-hidden="true" />
                Merge (demo)
              </Button>
            </Tooltip>
          )}
          <Tooltip
            content={
              allDone
                ? "Put the demo back to its first version and start the tour over"
                : "Start the demo over as first opened: its commits, threads, reviews and merge, and your marks"
            }
          >
            <Button
              size="sm"
              variant="ghost"
              data-demo-reset=""
              aria-busy={busy === "reset"}
              disabled={busy !== null}
              onClick={() => void operate("reset")}
            >
              <RotateCcw size={13} aria-hidden="true" />
              {allDone ? "Start over" : "Reset"}
            </Button>
          </Tooltip>
          <Button size="sm" variant="ghost" data-demo-close="" onClick={() => closeTab(pr)}>
            Close demo
          </Button>
        </div>
      </div>
    </section>
  );
};

const Shortcuts = ({ ids }: { ids: readonly ShortcutId[] }): ReactNode =>
  ids.length === 0 ? null : (
    <span className={kbdsClass}>
      {ids.map((id) => (
        <Kbd key={id} variant="subtle">
          {shortcutText(id)}
        </Kbd>
      ))}
    </span>
  );

/** Takes the user to step `id`, through the same actions its shortcuts run. */
const runStep = (
  id: TourStepId,
  pr: PrTab,
  session: SessionWithRanges,
  tour: DemoTourPayload,
  operate: (name: DemoOperation) => Promise<void>,
): void => {
  const { movedTarget, valueFlow, movedSource } = tour.targets;
  switch (id) {
    case "marks":
      if (useUi.getState().focusLine === null) void navigateUnreviewed(1);
      else toggleReviewed();
      return;
    case "commits": {
      const first = session.commits[0]?.oid;
      if (first !== undefined) switchScope(first);
      return;
    }
    case "rebase": {
      if (!tour.pushed) {
        void operate("push");
        return;
      }
      const since = sinceScopeOf(session);
      if (since !== null) switchScope(since);
      return;
    }
    case "inbox":
      setInspectorTab("inbox");
      return;
    case "moved":
      void jump(() => ({
        kind: "diff",
        scope: "head",
        path: movedTarget.path,
        target: { kind: "line", side: "RIGHT", line: movedTarget.line },
        widenContext: true,
      }));
      return;
    case "intel":
      if (!useUi.getState().blameGutterOpen) toggleBlameGutter();
      void jump(() => ({
        kind: "diff",
        scope: "head",
        path: movedSource.path,
        target: { kind: "file-start" },
      }));
      return;
    case "flow":
      void jump(() => ({
        kind: "diff",
        scope: "head",
        path: valueFlow.path,
        target: { kind: "line", side: "RIGHT", line: valueFlow.line },
        widenContext: true,
        afterSelect: () => {
          if (!reviewShown(pr.locator)) return;
          openRabbitHole({
            commit: session.head,
            scope: "head",
            path: valueFlow.path,
            line: valueFlow.line,
            column: valueFlow.column,
            side: "RIGHT",
            surface: "diff",
            symbolHint: valueFlow.symbol,
          });
        },
      }));
      return;
    case "merge":
      if (tour.merged) setInspectorTab("convo");
      else void operate("merge");
      return;
  }
};
