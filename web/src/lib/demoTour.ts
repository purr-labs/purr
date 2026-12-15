// The demo tour's model: its steps, the progress kept per demo scenario, and what the review shows
// for each step. A step is done only by an outcome the review itself shows (a mark, a comment, a
// submitted review, a push, a merge), never by a panel opened along the way.

import {
  DEMO_PROVIDER,
  type DemoTourPayload,
  type NotePayload,
  type ReviewThreadPayload,
  type SessionPayload,
  type TimelineEventPayload,
} from "@purr/api-types";

import { rangeViewOf, sinceScopeOf, type SessionWithRanges } from "./scope.ts";

/** The tour's counted steps, in the order it offers them. */
export const TOUR_STEP_IDS = [
  "generated",
  "commit",
  "moved",
  "threads",
  "context",
  "submit",
  "push",
  "since",
  "merge",
] as const;

export type TourStepId = (typeof TOUR_STEP_IDS)[number];

export const isTourStepId = (value: unknown): value is TourStepId =>
  typeof value === "string" && (TOUR_STEP_IDS as readonly string[]).includes(value);

/**
 * One demo scenario's tour progress: the change it was made on (its locator, compared with ===),
 * the steps done there in the order they were done, and what the review showed for each when it
 * was done (`tourEvidence` then), which the recap says as history. A change made in its place (a
 * reset, here or in another window) starts with none: its review shows none of those outcomes.
 */
export interface ScenarioProgress {
  readonly change: string;
  readonly steps: readonly TourStepId[];
  readonly evidence: Readonly<Partial<Record<TourStepId, string>>>;
  /**
   * The head files the server confirmed reviewed in the last view before the author's push, each
   * by path with its blob (`reviewedBlobs`). Absent when the tour never saw the change unpushed.
   */
  readonly reviewedBeforePush?: Readonly<Record<string, string>>;
}

/** Tour progress by demo scenario, by the scenario's opaque id. */
export type TourProgress = Readonly<Record<string, ScenarioProgress>>;

const NO_STEPS: readonly TourStepId[] = [];
const NO_EVIDENCE: ScenarioProgress["evidence"] = {};

/** Demo scenario `scenario`'s progress when it was made on change `change`, else undefined. */
const progressOn = (
  state: { readonly tourSteps: TourProgress },
  scenario: string,
  change: string,
): ScenarioProgress | undefined => {
  const progress = Object.hasOwn(state.tourSteps, scenario) ? state.tourSteps[scenario] : undefined;
  return progress?.change === change ? progress : undefined;
};

/** The steps done on change `change` of demo scenario `scenario` (a stable empty list when none). */
export const tourStepsOf = (
  state: { readonly tourSteps: TourProgress },
  scenario: string,
  change: string,
): readonly TourStepId[] => progressOn(state, scenario, change)?.steps ?? NO_STEPS;

/** What the review showed for each step done on change `change`, when it was done. */
export const tourRecordOf = (
  state: { readonly tourSteps: TourProgress },
  scenario: string,
  change: string,
): ScenarioProgress["evidence"] => progressOn(state, scenario, change)?.evidence ?? NO_EVIDENCE;

/** The reviewed head files recorded on change `change` before its push, if the tour saw one. */
export const tourBaselineOf = (
  state: { readonly tourSteps: TourProgress },
  scenario: string,
  change: string,
): ScenarioProgress["reviewedBeforePush"] =>
  progressOn(state, scenario, change)?.reviewedBeforePush;

/** The session's reviewed head files, each by path with its blob. */
export const reviewedBlobs = (session: SessionPayload): Record<string, string> =>
  Object.fromEntries(
    session.headFiles.filter((file) => file.reviewed).map((file) => [file.path, file.blob]),
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * The tour the session's provider carries, or null when it carries none: read from the
 * provider's own fields, so a change offers the tour by what its session says, not by its name.
 */
export const demoTourOf = (session: SessionPayload | undefined): DemoTourPayload | null => {
  const fields = session?.provider?.[DEMO_PROVIDER];
  if (!isRecord(fields) || !isRecord(fields.targets) || !isRecord(fields.names)) return null;
  if (!isRecord(fields.scenario) || typeof fields.scenario.id !== "string") return null;
  if (typeof fields.pushed !== "boolean" || typeof fields.merged !== "boolean") return null;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own DemoTourPayload, checked by its state, scenario, targets and names
  return fields as unknown as DemoTourPayload;
};

/** The last segment of `path`, as prompts name a file. */
export const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** What the review shows, read by the tour. */
export interface TourView {
  readonly session: SessionWithRanges;
  readonly threads: readonly ReviewThreadPayload[];
  readonly timeline: readonly TimelineEventPayload[];
  readonly notes: readonly NotePayload[];
}

const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;

/**
 * What the review shows the user did for each step, said as the evidence itself; a step with no
 * entry shows nothing done. The tour ticks a step off from this, and its recap says it. The push
 * says what it kept only from `reviewedBeforePush`, the files reviewed before it.
 */
export const tourEvidence = (
  tour: DemoTourPayload,
  view: TourView,
  reviewedBeforePush?: Readonly<Record<string, string>>,
): Partial<Record<TourStepId, string>> => {
  const { session } = view;
  const { targets } = tour;
  const evidence: Partial<Record<TourStepId, string>> = {};
  const headFile = (path: string) => session.headFiles.find((file) => file.path === path);
  const mine = (comment: { pending: boolean; author?: string }): boolean =>
    comment.pending || (session.viewerLogin !== null && comment.author === session.viewerLogin);

  const generated = session.headFiles.filter((file) => file.generated);
  if (generated.length > 0 && generated.every((file) => file.reviewed)) {
    const added = generated.reduce((sum, file) => sum + file.additions, 0);
    const removed = generated.reduce((sum, file) => sum + file.deletions, 0);
    evidence.generated = `${plural(generated.length, "generated file")} reviewed, +${added} −${removed}`;
  }

  const commit = session.commits.find(
    (item) =>
      item.fileCount > 0 &&
      item.reviewedCount === item.fileCount &&
      item.files.some((file) => !file.generated),
  );
  if (commit !== undefined) {
    evidence.commit = `Every file of ${commit.short} “${commit.subject}” reviewed`;
  }

  const span = targets.behaviorChange;
  const inSpan = (line: number | null): line is number =>
    line !== null && line >= span.line && line <= span.endLine;
  const comment = view.threads.find(
    (thread) =>
      thread.path === span.path &&
      thread.side === "RIGHT" &&
      inSpan(thread.line) &&
      thread.comments.some(mine),
  );
  const spanBlob = headFile(span.path)?.blob;
  const note = view.notes.find(
    (item) => item.blobSha === spanBlob && item.side === "RIGHT" && inSpan(item.line),
  );
  const where = comment?.line ?? note?.line;
  if (where !== undefined && where !== null) {
    const name = tour.names.movedFunction ?? targets.movedTarget.symbol;
    evidence.moved = `${comment === undefined ? "Note" : "Comment"} on ${fileName(span.path)}:${where}, in the moved ${name}`;
  }

  const asked = view.threads.filter((thread) => targets.inboxThreads.includes(thread.id));
  const resolved = asked.filter((thread) => thread.isResolved).length;
  const answered = asked.filter(
    (thread) => !thread.isResolved && thread.comments.some(mine),
  ).length;
  if (resolved + answered > 0) {
    evidence.threads = [
      resolved > 0 ? `${plural(resolved, "thread")} resolved` : null,
      answered > 0 ? `${plural(answered, "thread")} answered` : null,
    ]
      .filter((part) => part !== null)
      .join(", ");
  }

  const context = [targets.dependency.path, targets.docs.path].map((path) => ({
    path,
    file: headFile(path),
  }));
  if (context.every(({ file }) => file?.reviewed === true)) {
    evidence.context = `${context.map(({ path }) => fileName(path)).join(" and ")} reviewed`;
  }

  const submitted = view.timeline.findLast(
    (event) =>
      event.type === "review" &&
      session.viewerLogin !== null &&
      event.actor === session.viewerLogin &&
      event.commentCount > 0,
  );
  if (submitted?.type === "review") {
    evidence.submit = `Review submitted with ${plural(submitted.commentCount, "comment")}`;
  }

  if (tour.pushed) {
    // Kept: a file reviewed before the push that is still reviewed with the same bytes, so a file
    // reviewed only after it never counts. Changed: one the push gave new bytes.
    const before = Object.entries(reviewedBeforePush ?? {});
    const kept = before.filter(([path, blob]) => {
      const file = headFile(path);
      return file?.reviewed === true && file.blob === blob;
    }).length;
    const changed = before.filter(([path, blob]) => {
      const file = headFile(path);
      return file !== undefined && file.blob !== blob;
    }).length;
    evidence.push =
      kept === 0
        ? "The author rebased and pushed a fix"
        : `${plural(kept, "reviewed file")} kept ${kept === 1 ? "its mark" : "their marks"} through the rebase${changed > 0 ? `. ${plural(changed, "file")} changed and needed another look` : ""}`;
    // Reviewed at head, or in the range since the viewer's review: marking only what changed
    // since leaves the rest of the file, never reviewed, unreviewed at head.
    const since = sinceScopeOf(session);
    const sinceFile = (since === null ? undefined : rangeViewOf(session, since))?.files.find(
      (file) => file.path === targets.fix.path,
    );
    if (headFile(targets.fix.path)?.reviewed === true || sinceFile?.reviewed === true) {
      evidence.since = `The fix in ${fileName(targets.fix.path)} reviewed`;
    }
  }

  if (tour.merged) evidence.merge = "Merged on this machine only";
  return evidence;
};

/** The change's review threads still open, whoever opened them. */
export const openThreads = (threads: readonly ReviewThreadPayload[]): number =>
  threads.filter((thread) => !thread.isResolved).length;
