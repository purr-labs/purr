// The demo's guided tour: a strip above the review that names the next thing to try, a checklist
// of every step with what the review shows for the ones done, and the demo's own operations
// (reset, close). It shows over the review of a change whose session carries the tour
// (`demoTourOf`), never over a commit tab opened from it. A step ticks off only when the review
// shows its outcome (`tourEvidence`), whichever way the user got there, and its progress is kept
// per demo scenario, so each language's tour stands apart.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useIsMutating } from "@tanstack/react-query";
import {
  DEMO_PROVIDER,
  type DemoOperation,
  type DemoTourPayload,
  type FileView,
  type SessionPayload,
} from "@purr/api-types";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  History,
  RotateCcw,
  Route,
  UnfoldVertical,
} from "lucide-react";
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
  openInSplit,
  runProviderOperation,
  sendProviderOperation,
  setReviewed,
  switchScope,
} from "../actions.ts";
import { COMMAND_HANDLERS, runLineComment } from "../lib/commandPalette.ts";
import {
  demoTourOf,
  fileName,
  openThreads,
  reviewedBlobs,
  TOUR_STEP_IDS,
  tourBaselineOf,
  tourEvidence,
  tourRecordOf,
  tourStepsOf,
  type TourStepId,
} from "../lib/demoTour.ts";
import { CONTEXT_STEPS } from "../lib/diff.ts";
import { usePendingReview } from "../lib/pendingReview.ts";
import type { PrTab } from "../lib/prRef.ts";
import { sinceScopeOf, type SessionWithRanges } from "../lib/scope.ts";
import { shortcutText, type ShortcutId } from "../lib/shortcuts.ts";
import { pendingWritesFilter } from "../queries/acting.ts";
import { useNotes } from "../queries/notes.ts";
import { useReview } from "../queries/review.ts";
import { useSession, useSessionFlag } from "../queries/session.ts";
import { jump, navigateUnreviewed } from "../reviewNavigation.ts";
import {
  clearTourSteps,
  closeTab,
  openRabbitHole,
  recordTourBaseline,
  recordTourStep,
  setInspectorTab,
  toast,
  effectiveContext,
  toggleBlameGutter,
  useUi,
} from "../store.ts";
import { currentTourChange, replaceTourChange, reviewShown } from "../tourChange.ts";

/** What a step's copy and action read: the tour, its language's names, and where the user is. */
interface StepContext {
  readonly pr: PrTab;
  readonly tour: DemoTourPayload;
  readonly session: SessionWithRanges;
  /** The moved function's and the followed value's names in this scenario's language. */
  readonly names: { readonly moved: string; readonly flow: string };
  readonly scope: string;
  readonly focusLine: string | null;
  /** The "Since my review" range to open, or null when there is none. */
  readonly sinceScope: string | null;
  /**
   * Whether the user reads the fix as a hunk inside its function, where ⇧X has the function to
   * show: in the Since my review range after the push, on the fix's file, at the narrowest context.
   * A wider context may show the whole function already.
   */
  readonly fixAsHunk: boolean;
  /**
   * Whether the since step's button marks the fix's file: on it where the step shows it, as a
   * hunk in Since my review, or at head when there is no such range.
   */
  readonly fixMarkable: boolean;
  /** The first generated file not yet reviewed. */
  readonly generatedTodo: FileView | undefined;
  /** The first of the dependency and docs files not yet reviewed. */
  readonly contextTodo: { readonly path: string; readonly line: number } | undefined;
  /** The change's threads still open. */
  readonly openThreads: number;
  /** The viewer's comments waiting in their pending review. */
  readonly drafts: number;
}

type StepGroupId = "first" | "version";

const STEP_GROUPS: readonly { id: StepGroupId; label: string }[] = [
  { id: "first", label: "First pass" },
  { id: "version", label: "A new version" },
];

/**
 * Whether the fix can be shown where ⇧X has a function to expand around it: in the range since
 * the viewer's review, after the push. At head the fix's file is added whole, so there is nothing
 * around it to expand.
 */
const foldOffered = ({ tour, sinceScope }: Pick<StepContext, "tour" | "sinceScope">): boolean =>
  tour.pushed && sinceScope !== null;

interface TourStep {
  readonly id: TourStepId;
  readonly group: StepGroupId;
  readonly title: string;
  /** One line: what to do, in this scenario's names. */
  readonly hint: (context: StepContext) => string;
  readonly shortcuts: readonly ShortcutId[];
  /** The label of the step's own button, which runs the same action as its shortcuts. */
  readonly action: (context: StepContext) => string;
  /** The demo operation the step's button runs, where it runs one. */
  readonly operation?: DemoOperation;
  /** Why the step cannot be taken in the change's present state, when it cannot. */
  readonly unavailable?: (context: StepContext) => string | null;
}

const MERGED_FIRST = "The demo was merged before the author pushed. Reset it to try this step.";

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;

const TOUR_STEPS: Readonly<Record<TourStepId, TourStep>> = {
  generated: {
    id: "generated",
    group: "first",
    title: "Check generated churn, then set it aside",
    hint: () =>
      "Generated files are summarized apart from hand-written code. Look over the summary for anything unexpected, then mark them reviewed.",
    shortcuts: ["pr.toggleReviewed"],
    action: ({ generatedTodo }) =>
      generatedTodo === undefined
        ? "Open a generated file"
        : `Open ${fileName(generatedTodo.path)}`,
    unavailable: ({ session }) =>
      session.headFiles.some((file) => file.generated)
        ? null
        : "This change has no generated files.",
  },
  commit: {
    id: "commit",
    group: "first",
    title: "Review one commit in full",
    hint: () =>
      `${shortcutText("pr.nextUnreviewed")} goes to the next unreviewed hunk, ${shortcutText("pr.toggleHunkReviewed")} marks it, ${shortcutText("pr.undoReview")} undoes a mark. Hide reviewed files to see what's left.`,
    shortcuts: ["pr.nextUnreviewed", "pr.toggleHunkReviewed", "pr.undoReview"],
    action: ({ scope, session }) =>
      session.commits.some((commit) => commit.oid === scope)
        ? "Next unreviewed hunk"
        : "Open a commit",
  },
  moved: {
    id: "moved",
    group: "first",
    title: "Find the change in moved code",
    hint: ({ names, tour }) =>
      `${names.moved} moved to ${fileName(tour.targets.movedTarget.path)}. Compare it with where it came from. ${shortcutText("pr.commentLine")} comments for the author, and ${shortcutText("pr.noteLine")} keeps a private note only you see.`,
    shortcuts: ["pr.commentLine", "pr.noteLine"],
    action: () => "Show the moved function",
  },
  threads: {
    id: "threads",
    group: "first",
    title: "Answer the open threads",
    hint: () => "Work through the reviewers' threads as a queue. Resolve one or reply to it.",
    shortcuts: ["pr.toggleInbox", "inbox.resolve"],
    action: () => "Open Review Inbox",
  },
  context: {
    id: "context",
    group: "first",
    title: "Check the dependency and the docs",
    hint: ({ tour }) =>
      `${fileName(tour.targets.dependency.path)} adds a dependency with a fictional advisory. Open its chip to check the advisory and the fixed version, then read ${fileName(tour.targets.docs.path)} rendered and mark both files reviewed.`,
    shortcuts: ["pr.toggleReviewed"],
    action: ({ contextTodo }) =>
      contextTodo === undefined ? "Open the dependency" : `Open ${fileName(contextTodo.path)}`,
  },
  submit: {
    id: "submit",
    group: "first",
    title: "Send your comments as one review",
    hint: ({ drafts, tour }) =>
      drafts > 0
        ? `${drafts === 1 ? "1 comment waits as a draft" : `${drafts} comments wait as drafts`}. Send ${drafts === 1 ? "it" : "them together"} as one review with a verdict${tour.pushed ? "" : ", now or after the author pushes"}.`
        : "Nothing is drafted yet. Comment on a line first, then send it with the review.",
    shortcuts: ["pr.commentLine", "pr.openReviewBar"],
    action: ({ drafts }) => (drafts > 0 ? "Open the review bar" : "Write a comment"),
  },
  push: {
    id: "push",
    group: "version",
    title: "Keep your progress through a rebase",
    hint: () =>
      "Main moves on and the author rebases onto it with a fix. Your marks stay on the code you already read.",
    shortcuts: [],
    action: () => "Push a new version",
    operation: "push",
    unavailable: ({ tour }) =>
      !tour.pushed && tour.pushRefusal === "merged" ? MERGED_FIRST : null,
  },
  since: {
    id: "since",
    group: "version",
    title: "Check the fix in context",
    hint: ({ tour, sinceScope }) =>
      sinceScope === null
        ? `Show the fix in ${fileName(tour.targets.fix.path)} and review it.`
        : "Since my review shows only what changed after you reviewed.",
    // None: before the user is on the fix, `r` would mark another file. On it, ⇧X shows instead.
    shortcuts: [],
    action: ({ sinceScope, fixMarkable }) =>
      fixMarkable
        ? "Mark file reviewed"
        : sinceScope === null
          ? "Show the fix"
          : "Show the fix since your review",
    unavailable: ({ tour }) => {
      if (tour.pushed) return null;
      return tour.pushRefusal === "merged" ? MERGED_FIRST : "This comes after the author's push.";
    },
  },
  merge: {
    id: "merge",
    group: "version",
    title: "Close it out",
    hint: ({ openThreads: open }) =>
      open > 0
        ? `${plural(open, "thread")} still open. Settle what you need to, then merge.`
        : "Nothing is left open. Merge when you're ready.",
    shortcuts: [],
    action: () => "Merge (demo)",
    operation: "merge",
  },
};

/** The deeper ways in, offered and never counted: opening one shows nothing learned. */
type DeeperId = "fold" | "blame" | "flow" | "definition" | "split";

interface DeeperStep {
  readonly id: DeeperId;
  readonly icon: ReactNode;
  readonly title: (context: StepContext) => string;
  readonly shortcuts: readonly ShortcutId[];
  readonly action: string;
  /** Whether this scenario offers it. */
  readonly offered: (context: StepContext) => boolean;
}

const DEEPER_STEPS: readonly DeeperStep[] = [
  {
    // The since step's lesson, to come back to once it is done.
    id: "fold",
    icon: <UnfoldVertical size={13} aria-hidden="true" />,
    title: ({ tour }) => `Expand the function around the fix in ${fileName(tour.targets.fix.path)}`,
    shortcuts: ["pr.toggleHunkSymbol"],
    action: "Show the fix since your review",
    offered: foldOffered,
  },
  {
    id: "blame",
    icon: <History size={13} aria-hidden="true" />,
    title: ({ names }) => `See which commit last changed each line of ${names.moved}`,
    shortcuts: ["pr.toggleBlameGutter"],
    action: "Show blame",
    offered: () => true,
  },
  {
    id: "flow",
    icon: <Route size={13} aria-hidden="true" />,
    title: ({ names }) => `Follow ${names.flow} across files, and mark what you read there`,
    shortcuts: ["pr.rabbitHole", "rabbit.markReviewed"],
    action: "Follow it",
    offered: () => true,
  },
  {
    id: "definition",
    icon: <BookOpen size={13} aria-hidden="true" />,
    title: ({ tour }) => `Peek at the definition of ${tour.targets.definition?.symbol ?? ""}`,
    shortcuts: ["pr.definitionPeek"],
    action: "Show the call",
    offered: ({ tour }) => tour.targets.definition !== null,
  },
  {
    id: "split",
    icon: <Columns2 size={13} aria-hidden="true" />,
    title: ({ tour }) => `Read ${fileName(tour.targets.valueFlow.path)} beside the diff`,
    shortcuts: [],
    action: "Open in a split",
    offered: () => true,
  },
];

const OPERATION_FAILED: Readonly<Record<DemoOperation, string>> = {
  push: "Push failed",
  merge: "Merge failed",
  reset: "Reset failed",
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
  flexWrap: "wrap",
});

const leadClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2.5",
  minWidth: "[0]",
  flex: "[1 1 320px]",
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

// As the strip narrows, the hint gives way first, then the title; the keys never do.
const promptTitleClass = css({
  fontWeight: "semibold",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  minWidth: "[4em]",
  flexShrink: "1",
});

const promptHintClass = css({
  color: "text.muted",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  minWidth: "[0]",
  flexShrink: "[1000]",
});

const keyClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1.5",
  flex: "none",
  whiteSpace: "nowrap",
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
  flexDirection: "column",
  gap: "1",
  // Focused only as the popover opens, to keep it at its top: never a focus stop of its own.
  outline: "none",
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
      deeper: { paddingBlock: "1.5" },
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

const deeperIconClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: "[18px]",
  height: "[18px]",
  flex: "none",
  color: "text.muted",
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

/* ----------------------------------------------------------------- the strip */

const carriesTour = (session: SessionPayload): boolean => demoTourOf(session) !== null;

/**
 * Resets the demo: its provider makes a new change in place of `pr`'s, which it no longer serves,
 * and answers its ref (asked of the landing data, for the same scenario, only when the answer
 * names none). Where it opens is decided once that is known, from what is shown then: in the old
 * one's place when its review is what the user sees, its tab closed; otherwise in the background,
 * the old tab closed when that leaves what is shown alone, and kept, showing its change gone,
 * under a commit tab opened over it (`replaceTourChange`). A newer reset that replaced that change
 * meanwhile is followed the same way (`useTourFollow`).
 */
const resetDemo = async (pr: PrTab, scenario: string): Promise<void> => {
  const { replacedBy } = await sendProviderOperation(pr, DEMO_PROVIDER, "reset");
  const next = replacedBy ?? (await currentTourChange(scenario, pr.locator));
  if (next !== undefined) replaceTourChange(pr, next, reviewShown(pr.locator), scenario);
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

const NO_THREADS: never[] = [];

const DemoTourBar = ({
  session,
  tour,
  pr,
}: {
  session: SessionWithRanges;
  tour: DemoTourPayload;
  pr: PrTab;
}): ReactNode => {
  const scenario = tour.scenario.id;
  const scope = useUi((state) => state.scope);
  const focusLine = useUi((state) => state.focusLine);
  const path = useUi((state) => state.path);
  const fixPath = tour.targets.fix.path;
  const fixExpanded = useUi((state) => (state.symbolView[fixPath]?.expanded.length ?? 0) > 0);
  const narrowest = useUi((state) => effectiveContext(state) === CONTEXT_STEPS[0]);
  const doneSteps = useUi((state) => tourStepsOf(state, scenario, pr.locator));
  const recorded = useUi((state) => tourRecordOf(state, scenario, pr.locator));
  const reviewedBeforePush = useUi((state) => tourBaselineOf(state, scenario, pr.locator));
  const checklistHead = useRef<HTMLDivElement>(null);
  const review = useReview().data;
  const threads = review?.threads ?? NO_THREADS;
  const timeline = review?.timeline ?? NO_THREADS;
  const notes = useNotes().data?.notes ?? NO_THREADS;
  const [checklistOpen, setChecklistOpen] = useState(false);
  const [busy, setBusy] = useState<DemoOperation | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const announced = useRef(doneSteps.length);

  const evidence = useMemo(
    () => tourEvidence(tour, { session, threads, timeline, notes }, reviewedBeforePush),
    [tour, session, threads, timeline, notes, reviewedBeforePush],
  );

  // What the review shows is the server's answer only once no write of the change is in flight
  // and every mark it shows was acknowledged: until then it may show an optimistic mark or
  // comment the server goes on to refuse.
  const writing = useIsMutating(pendingWritesFilter(pr)) > 0;
  const unacknowledged = usePendingReview(pr).some((entry) => entry.ack === undefined);
  const confirmed = !writing && !unacknowledged;

  // Until the author pushes, what the server confirmed reviewed is the baseline the push's
  // evidence says was kept.
  useEffect(() => {
    if (confirmed && !tour.pushed) recordTourBaseline(scenario, pr.locator, reviewedBlobs(session));
  }, [confirmed, tour.pushed, session, scenario, pr.locator]);

  // A step the review shows done is recorded once, and stays done across relaunches.
  useEffect(() => {
    if (!confirmed) return;
    for (const id of TOUR_STEP_IDS) {
      const said = evidence[id];
      if (said !== undefined) recordTourStep(scenario, pr.locator, id, said);
    }
  }, [confirmed, evidence, scenario, pr.locator]);

  const sinceScope = sinceScopeOf(session);
  const fixAsHunk =
    foldOffered({ tour, sinceScope }) && scope === sinceScope && path === fixPath && narrowest;
  const context: StepContext = {
    pr,
    tour,
    session,
    names: {
      moved: tour.names.movedFunction ?? tour.targets.movedTarget.symbol,
      flow: tour.names.flowValue ?? tour.targets.valueFlow.symbol,
    },
    scope,
    focusLine,
    sinceScope,
    fixAsHunk,
    fixMarkable: sinceScope === null ? scope === "head" && path === fixPath : fixAsHunk,
    generatedTodo: session.headFiles.find((file) => file.generated && !file.reviewed),
    contextTodo: [tour.targets.dependency, tour.targets.docs].find(
      (place) => session.headFiles.find((file) => file.path === place.path)?.reviewed !== true,
    ),
    openThreads: openThreads(threads),
    drafts: threads.reduce(
      (sum, thread) => sum + thread.comments.filter((comment) => comment.pending).length,
      0,
    ),
  };

  useEffect(() => {
    if (doneSteps.length > announced.current) {
      const latest = doneSteps[doneSteps.length - 1];
      if (latest !== undefined) {
        const said = evidence[latest];
        setAnnouncement(
          `Done step ${doneSteps.length} of ${TOUR_STEP_IDS.length}: ${TOUR_STEPS[latest].title}.${said === undefined ? "" : ` ${said}.`}`,
        );
      }
    }
    announced.current = doneSteps.length;
  }, [doneSteps, evidence]);

  // The review's own state, which the tour's completion is not.
  const { reviewed, total } = session.summary;
  const reviewState = `The review has ${reviewed} of ${plural(total, "file")} reviewed${context.openThreads > 0 ? ` and ${plural(context.openThreads, "thread")} open` : ""}.`;

  const done = new Set<TourStepId>(doneSteps);
  const doneCount = TOUR_STEP_IDS.filter((id) => done.has(id)).length;
  const allDone = doneCount === TOUR_STEP_IDS.length;
  const unavailableOf = (id: TourStepId): string | null =>
    done.has(id) ? null : (TOUR_STEPS[id].unavailable?.(context) ?? null);
  // The first step not done that can be taken now; else the first not done, which says why not.
  const pending = TOUR_STEP_IDS.filter((id) => !done.has(id));
  const nextId = pending.find((id) => unavailableOf(id) === null) ?? pending[0] ?? null;
  const next = nextId === null ? null : TOUR_STEPS[nextId];
  const nextUnavailable = nextId === null ? null : unavailableOf(nextId);

  const operate = async (name: DemoOperation): Promise<void> => {
    setBusy(name);
    try {
      if (name === "reset") {
        await resetDemo(pr, scenario);
        // The outcomes the tour ticked off were the old change's: its tour starts over with it.
        clearTourSteps(scenario);
        toast("The demo and its tour start over");
        return;
      }
      await runProviderOperation(pr, DEMO_PROVIDER, name);
      // The view it moves is the demo's review: another tab, or a commit tab opened over the
      // demo's, the user switched to meanwhile keeps its own inspector and scope.
      if (name === "push") {
        toast("The author pushed a new version. Files they didn't touch stay reviewed.");
      } else {
        if (reviewShown(pr.locator)) setInspectorTab("convo");
        toast("Merged on this machine only. No commit was made.");
      }
    } catch (error) {
      failureToast(OPERATION_FAILED[name], error);
    } finally {
      setBusy(null);
    }
  };

  const run = (id: TourStepId): void => {
    setChecklistOpen(false);
    runStep(id, context, operate);
  };

  const runDeeperStep = (id: DeeperId): void => {
    setChecklistOpen(false);
    runDeeper(id, pr, context);
  };

  return (
    <section data-demo-tour="" className={tourClass} aria-label="Demo tour">
      <div role="status" aria-live="polite" className={visuallyHidden()}>
        {announcement}
      </div>
      <div className={barClass}>
        <div className={leadClass}>
          <Tooltip content="This change lives only on this machine. Marks, comments, pushes and merges never reach GitHub.">
            <Badge tone="accent" size="sm" data-demo-language={tour.scenario.id}>
              {tour.scenario.language} demo
            </Badge>
          </Tooltip>
          <PopoverRoot open={checklistOpen} onOpenChange={setChecklistOpen}>
            <PopoverTrigger
              render={
                <Button size="sm" variant="default" data-demo-checklist-toggle="">
                  {allDone && <Check size={12} aria-hidden="true" />}
                  <span className={countClass}>
                    {allDone ? "Recap" : `Tour ${doneCount} / ${TOUR_STEP_IDS.length}`}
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
                  aria-label={allDone ? "Tour recap" : "Tour checklist"}
                  // Opens at its head, whichever of its rows has a button.
                  initialFocus={checklistHead}
                >
                  <div ref={checklistHead} tabIndex={-1} className={checklistHeadClass}>
                    {allDone ? (
                      <>
                        {recorded.push !== undefined && (
                          <Text size="caption" weight="semibold" data-demo-recap-kept="">
                            {recorded.push}.
                          </Text>
                        )}
                        <Text size="caption" tone="muted" data-demo-recap-state="">
                          {`The tour is complete. ${reviewState}`}
                        </Text>
                      </>
                    ) : (
                      <Text size="caption" tone="muted">
                        Take the steps in any order. Each ticks off when the review shows it done.
                      </Text>
                    )}
                  </div>
                  {STEP_GROUPS.map((group) => (
                    <div key={group.id} className={groupClass}>
                      <div className={groupLabelClass}>{group.label}</div>
                      <div className={groupClass} role="list" aria-label={group.label}>
                        {TOUR_STEP_IDS.filter((id) => TOUR_STEPS[id].group === group.id).map(
                          (id) => (
                            <StepRow
                              key={id}
                              step={TOUR_STEPS[id]}
                              number={TOUR_STEP_IDS.indexOf(id) + 1}
                              context={context}
                              done={done.has(id)}
                              current={nextId === id}
                              evidence={recorded[id] ?? evidence[id]}
                              unavailable={unavailableOf(id)}
                              busy={busy}
                              onRun={() => run(id)}
                            />
                          ),
                        )}
                      </div>
                    </div>
                  ))}
                  <div className={groupClass}>
                    <div className={groupLabelClass}>Go deeper, if you like</div>
                    <div className={groupClass} role="list" aria-label="Go deeper">
                      {DEEPER_STEPS.filter((step) => step.offered(context)).map((step) => (
                        <div
                          key={step.id}
                          role="listitem"
                          data-demo-deeper={step.id}
                          className={stepRowRecipe({ state: "deeper" })}
                        >
                          <div className={stepLeadClass}>
                            <span className={deeperIconClass}>{step.icon}</span>
                            <div className={stepTitleClass}>
                              <Text size="caption">{step.title(context)}</Text>
                              <Shortcuts ids={step.shortcuts} />
                            </div>
                          </div>
                          <Button
                            size="sm"
                            variant="ghost"
                            data-demo-deeper-run={step.id}
                            onClick={() => runDeeperStep(step.id)}
                          >
                            {step.action}
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                </PopoverPopup>
              </PopoverPositioner>
            </PopoverPortal>
          </PopoverRoot>
          {next === null ? (
            <span className={promptClass} data-demo-done="">
              <span className={promptTitleClass}>Tour complete</span>
              {context.fixAsHunk && <FoldKey expanded={fixExpanded} />}
              <span className={promptHintClass}>{reviewState} Read the recap or start over.</span>
            </span>
          ) : (
            <span className={promptClass} data-demo-next={next.id}>
              <span className={promptTitleClass}>Next: {next.title}</span>
              {/* On the fix as a hunk, ⇧X is the key that matters, whichever step is next. */}
              {context.fixAsHunk ? (
                <FoldKey expanded={fixExpanded} />
              ) : (
                <Shortcuts ids={next.shortcuts} />
              )}
              {/* On the fix with its own key, the since step's hint says nothing more: the
                  checklist keeps it, and the title, key and button get the room. */}
              {!(next.id === "since" && context.fixAsHunk) && (
                <Tooltip content={next.hint(context)}>
                  <span className={promptHintClass}>{nextUnavailable ?? next.hint(context)}</span>
                </Tooltip>
              )}
            </span>
          )}
        </div>
        <div className={actionsClass}>
          {next !== null && (
            <Button
              size="sm"
              variant="primary"
              data-demo-next-run={next.id}
              aria-busy={busy !== null && busy === next.operation}
              disabled={busy !== null || nextUnavailable !== null}
              onClick={() => run(next.id)}
            >
              {next.action(context)}
            </Button>
          )}
          <Tooltip content="Start the demo and its tour over as first opened, with its commits, threads, reviews, merge and your marks">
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

const StepRow = ({
  step,
  number,
  context,
  done,
  current,
  evidence,
  unavailable,
  busy,
  onRun,
}: {
  step: TourStep;
  number: number;
  context: StepContext;
  done: boolean;
  current: boolean;
  evidence: string | undefined;
  unavailable: string | null;
  busy: DemoOperation | null;
  onRun: () => void;
}): ReactNode => (
  <div
    role="listitem"
    data-demo-step={step.id}
    data-demo-step-done={done ? "true" : "false"}
    className={stepRowRecipe({ state: done ? "done" : current ? "current" : "pending" })}
  >
    <div className={stepLeadClass}>
      <span className={stepNumberRecipe({ done })} aria-hidden="true">
        {done ? <Check size={11} strokeWidth={2.5} /> : number}
      </span>
      <div className={stepTextClass}>
        <div className={stepTitleClass}>
          <Text size="caption" weight="semibold">
            {step.title}
          </Text>
          {!done && <Shortcuts ids={step.shortcuts} />}
        </div>
        {done ? (
          // What the review showed when the step was done.
          <Text size="caption" tone="muted" data-demo-step-evidence={step.id}>
            {evidence ?? "Done"}
          </Text>
        ) : (
          <Text size="caption" tone="muted">
            {step.hint(context)}
          </Text>
        )}
        {unavailable !== null && (
          <Text size="caption" data-demo-step-unavailable={step.id}>
            {unavailable}
          </Text>
        )}
      </div>
    </div>
    {!done && (
      <Button
        size="sm"
        variant={current ? "primary" : "default"}
        data-demo-step-run={step.id}
        aria-busy={busy !== null && busy === step.operation}
        disabled={busy !== null || unavailable !== null}
        onClick={onRun}
      >
        {step.action(context)}
      </Button>
    )}
  </div>
);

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

/** ⇧X and what it does to the fix's function now, said in full: the strip shrinks around it. */
const FoldKey = ({ expanded }: { expanded: boolean }): ReactNode => (
  <span
    className={keyClass}
    data-demo-key="pr.toggleHunkSymbol"
    data-demo-key-state={expanded ? "collapse" : "expand"}
  >
    <Kbd variant="subtle">{shortcutText("pr.toggleHunkSymbol")}</Kbd>
    <span>{expanded ? "folds the function" : "expands the function"}</span>
  </span>
);

/**
 * Lands on the fix, focused, where ⇧X has a function to expand around it: in Since my review, at
 * the narrowest context. A wider one, saved by the user or left by an earlier jump's widening,
 * could show the whole function already and leave ⇧X nothing to show. Narrowed for this landing
 * only (`contextOverride`, as a jump widens it). The saved context stays, and `x` cycles on from
 * there. With no such range, at head, at the user's context: the fix's file is added whole there.
 */
const showFix = ({ tour, sinceScope }: StepContext): void => {
  const { fix } = tour.targets;
  void jump(() => {
    // After the jump captured where it left from, so Back returns to that view as it was.
    if (sinceScope !== null) useUi.setState({ contextOverride: CONTEXT_STEPS[0] ?? null });
    return {
      kind: "diff",
      scope: sinceScope ?? "head",
      path: fix.path,
      target: { kind: "line", side: "RIGHT", line: fix.line },
    };
  });
};

/** Lands on line `line` of `path` in the change's review, in `scope`. */
const landOn = (path: string, line: number, scope: string): void => {
  void jump(() => ({
    kind: "diff",
    scope,
    path,
    target: { kind: "line", side: "RIGHT", line },
    widenContext: true,
  }));
};

/** Takes the user to step `id`, through the same actions its shortcuts and controls run. */
const runStep = (
  id: TourStepId,
  context: StepContext,
  operate: (name: DemoOperation) => Promise<void>,
): void => {
  const { tour, session } = context;
  const { targets } = tour;
  switch (id) {
    case "generated": {
      const file = context.generatedTodo;
      if (file !== undefined) {
        void jump(() => ({
          kind: "diff",
          scope: "head",
          path: file.path,
          target: { kind: "file-start" },
        }));
      }
      return;
    }
    case "commit": {
      if (session.commits.some((commit) => commit.oid === context.scope)) {
        void navigateUnreviewed(1);
        return;
      }
      // The first commit with hand-written code still to review that leaves the dependency and
      // the docs to their own step; else the first with any; else the first.
      const toReview = session.commits.filter(
        (item) => item.reviewedCount < item.fileCount && item.files.some((file) => !file.generated),
      );
      const contextPaths = [targets.dependency.path, targets.docs.path];
      const commit =
        toReview.find((item) => !item.files.some((file) => contextPaths.includes(file.path))) ??
        toReview[0] ??
        session.commits[0];
      if (commit !== undefined) switchScope(commit.oid);
      return;
    }
    case "moved":
      landOn(targets.movedTarget.path, targets.movedTarget.line, "head");
      return;
    case "threads":
      setInspectorTab("inbox");
      return;
    case "context": {
      const place = context.contextTodo ?? targets.dependency;
      landOn(place.path, place.line, "head");
      return;
    }
    case "submit": {
      if (context.drafts > 0) {
        COMMAND_HANDLERS["pr.openReviewBar"].run();
        return;
      }
      // Nothing drafted (a note and a resolve took the earlier steps): a comment on the moved
      // function, through the same composer its shortcut opens.
      const { movedTarget } = targets;
      void jump(() => ({
        kind: "diff",
        scope: "head",
        path: movedTarget.path,
        target: { kind: "line", side: "RIGHT", line: movedTarget.line },
        widenContext: true,
        afterSelect: () => {
          if (reviewShown(context.pr.locator)) runLineComment();
        },
      }));
      return;
    }
    case "push":
      void operate("push");
      return;
    case "since":
      // On the fix, the fix's own file marked reviewed: never a toggle, so a second click before
      // the first is confirmed keeps the mark, and never whichever file has focus.
      if (context.fixMarkable) {
        void setReviewed(targets.fix.path, true);
        return;
      }
      // In the range since the viewer's review, else at head: the fix is in neither a commit
      // the user happens to be reading nor one from before the push.
      showFix(context);
      return;
    case "merge":
      if (tour.merged) setInspectorTab("convo");
      else void operate("merge");
      return;
  }
};

/** Takes the user into deeper step `id`: the same panels its shortcut opens. */
const runDeeper = (id: DeeperId, pr: PrTab, context: StepContext): void => {
  const { targets } = context.tour;
  switch (id) {
    case "fold":
      showFix(context);
      return;
    case "blame": {
      const { behaviorChange } = targets;
      void jump(() => ({
        kind: "diff",
        scope: "head",
        path: behaviorChange.path,
        target: { kind: "line", side: "RIGHT", line: behaviorChange.line },
        afterSelect: () => {
          if (reviewShown(pr.locator) && !useUi.getState().blameGutterOpen) toggleBlameGutter();
        },
      }));
      return;
    }
    case "flow": {
      const { valueFlow } = targets;
      void jump(() => ({
        kind: "diff",
        scope: "head",
        path: valueFlow.path,
        target: { kind: "line", side: "RIGHT", line: valueFlow.line },
        widenContext: true,
        afterSelect: () => {
          if (!reviewShown(pr.locator)) return;
          openRabbitHole({
            commit: context.session.head,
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
    }
    case "definition":
      if (targets.definition !== null) {
        landOn(targets.definition.path, targets.definition.line, "head");
      }
      return;
    case "split":
      openInSplit(targets.valueFlow.path);
      return;
  }
};
