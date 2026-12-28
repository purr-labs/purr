// GitHub's merge-box copy, transcribed from the product (2026-09-02) and kept in
// ONE file so a wording drift is a one-line fix rather than a hunt through JSX.
//
// These strings are NOT an API contract — GitHub rewords its own UI. The server
// therefore sends purr facts and copy KEYS (`MergeGate`, `MergeBlockedReason`),
// never rendered prose, and everything below is a pure function of those keys.
// Nothing here decides anything: the gate decisions live in `src/mergeBox.ts` and
// are re-evaluated server-side before any merge.

import type {
  MergeBlockedReason,
  MergeErrorCode,
  MergeGate,
  MergeMethod,
  MergeStackBlocker,
  MergeStackInfo,
  UpdateBranchMethod,
} from "@purr/api-types";

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * One method's three strings: the split button's own label (step 1), the menu
 * row's title and explainer, and the confirm button's label (step 2). The
 * explainer takes the PR's commit count, which GitHub spells out ("The 3 commits
 * from this branch will be…") — singular for one commit, as GitHub does.
 */
export interface MergeMethodCopy {
  /** The split button's primary segment, step 1. */
  button: string;
  /** The menu row's own short title. */
  title: string;
  /** GitHub's one-line explanation, also rendered under the split button. */
  explainer: (commitCount: number) => string;
  /** The confirm button, step 2 — the only sender. */
  confirm: string;
}

export const MERGE_METHOD_COPY: Readonly<Record<MergeMethod, MergeMethodCopy>> = {
  MERGE: {
    button: "Merge pull request",
    title: "Create a merge commit",
    explainer: () =>
      "All commits from this branch will be added to the base branch via a merge commit.",
    confirm: "Confirm merge",
  },
  SQUASH: {
    button: "Squash and merge",
    title: "Squash and merge",
    explainer: (commitCount) =>
      `The ${plural(commitCount, "commit")} from this branch will be combined into one commit in the base branch.`,
    confirm: "Confirm squash and merge",
  },
  REBASE: {
    button: "Rebase and merge",
    title: "Rebase and merge",
    explainer: (commitCount) =>
      `The ${plural(commitCount, "commit")} from this branch will be rebased and added to the base branch.`,
    confirm: "Confirm rebase and merge",
  },
};

/** The status strip's headline and (optional) sub-line for one gate. */
export interface MergeStripCopy {
  headline: string;
  detail: string | null;
  /** Drives the strip's icon and colour: success, warning, blocked, or neutral. */
  tone: "success" | "warning" | "blocked" | "neutral";
}

/**
 * §1.3's table, keyed by gate. `UNSTABLE` and the two `BLOCKED`-ish rows take
 * counts, so this is a function rather than a constant map.
 *
 * `HAS_HOOKS` reads exactly like `CLEAN`, deliberately: GitHub does not surface
 * pre-receive hooks differently, and inventing a line purr made up would be worse
 * than saying the true thing GitHub says.
 */
export const mergeStripCopy = (
  gate: MergeGate,
  input: {
    baseRefName: string;
    headRefName: string | null;
    counts: { failure: number; pending: number };
    blocked: MergeBlockedReason | null;
    /** The PR's stack membership, needed only to resolve `stack_layer_blocked`'s
     * `Blocked by #<n> · <reason>` copy (§5.4) — absent/null for every other gate. */
    stack?: MergeStackInfo | null;
  },
): MergeStripCopy => {
  switch (gate) {
    case "clean":
    case "has_hooks":
      return {
        headline: "This branch has no conflicts with the base branch",
        detail: "Merging can be performed automatically.",
        tone: "success",
      };
    case "unstable":
      return {
        headline: "Some checks were not successful",
        // GitHub keeps the no-conflicts reassurance here too — the branch itself
        // is fine, only some non-required check is not.
        detail: `${checkCountsText(input.counts)} — this branch has no conflicts with the base branch`,
        tone: "warning",
      };
    case "blocked":
      return { ...blockedCopy(input.blocked, input.stack ?? null), tone: "blocked" };
    case "behind":
      return {
        headline: OUT_OF_DATE_HEADLINE,
        detail: outOfDateDetail(input.baseRefName),
        tone: "blocked",
      };
    case "dirty":
      return {
        headline: "This branch has conflicts that must be resolved",
        detail: "Use the web editor or the command line to resolve conflicts.",
        tone: "blocked",
      };
    case "unknown":
      return {
        headline: "Checking for ability to merge automatically…",
        detail: null,
        tone: "neutral",
      };
    case "draft":
      return {
        headline: "This pull request is still a work in progress",
        detail: "Draft pull requests cannot be merged.",
        tone: "neutral",
      };
    case "merged":
      return {
        headline: "Pull request successfully merged and closed",
        detail:
          input.headRefName === null
            ? "You're all set."
            : `You're all set — the ${input.headRefName} branch can be safely deleted.`,
        tone: "success",
      };
    case "closed":
      return {
        headline: "This pull request is closed",
        detail: "Reopen it on GitHub to merge.",
        tone: "neutral",
      };
    default:
      // `gate` narrows to `never` here only while every `MergeGate` above is
      // handled — adding one to the union makes THIS line a compile error rather
      // than letting a gate silently render no copy at all. The runtime throw is
      // unreachable; it exists so every path returns (oxlint's
      // `consistent-return` cannot see the switch's exhaustiveness).
      return unhandledGate(gate);
  }
};

const unhandledGate = (gate: never): never => {
  throw new Error(`unhandled merge gate: ${String(gate)}`);
};

/** "2 failing, 1 pending checks" — omitting whichever count is zero. */
export const checkCountsText = ({
  failure,
  pending,
}: {
  failure: number;
  pending: number;
}): string => {
  const parts: string[] = [];
  if (failure > 0) parts.push(`${failure} failing`);
  if (pending > 0) parts.push(`${pending} pending`);
  return parts.length > 0 ? `${parts.join(", ")} checks` : "Some checks were not successful";
};

/**
 * A stack blocker's `reason` — `"closed"`/`"draft"` or the blocking layer's own
 * `MergeGate` — in the same human words this file already uses for that gate
 * (§5.4's "Copy" bullet). `clean`/`has_hooks`/`unstable`/`merged` cannot reach
 * here (a mergeable or already-merged layer is never pushed onto `blockedBy`),
 * but the switch stays exhaustive so a new `MergeGate` value fails to compile
 * rather than falling through silently.
 */
const stackBlockerReasonWord = (reason: MergeStackBlocker["reason"]): string => {
  switch (reason) {
    case "closed":
      return "closed";
    case "draft":
      return "draft";
    // Matches the `dirty`/`behind` strip copy: both describe a branch that
    // cannot be merged as-is because of what is IN it relative to the base.
    case "dirty":
    case "behind":
      return "conflicts";
    // The `blocked` gate covers review/approval/check requirements purr cannot
    // always tell apart from here — same ambiguity `blockedCopy`'s own
    // `"other"` fallback names below.
    case "blocked":
      return "changes requested or checks failing";
    case "unstable":
      return "checks failing";
    case "unknown":
      return "not mergeable";
    case "clean":
    case "has_hooks":
      return "mergeable";
    case "merged":
      return "already merged";
    default:
      return unhandledGate(reason);
  }
};

/** §5.4: the FIRST (lowest-position) blocker, GitHub-style — `Blocked by #1005 ·
 * changes requested or checks failing`, with `(+N more)` appended when other
 * layers are blocked too. */
const stackBlockedCopy = (
  stack: MergeStackInfo | null,
): { headline: string; detail: string | null } => {
  const [first, ...rest] = stack?.blockedBy ?? [];
  if (first === undefined) {
    // Defensive only: `gate: "blocked"` with `blocked.kind ===
    // "stack_layer_blocked"` is never sent without at least one blocker
    // (`src/mergeBox.ts`'s `stackBlocks` requires `blockedBy.length > 0`).
    return { headline: "Merging is blocked", detail: null };
  }
  const more = rest.length;
  return {
    headline: `Blocked by #${first.number} · ${stackBlockerReasonWord(first.reason)}${
      more > 0 ? ` (+${more} more)` : ""
    }`,
    detail: null,
  };
};

/** §1.3's `BLOCKED` sub-lines, from the reason the server derived. */
const blockedCopy = (
  blocked: MergeBlockedReason | null,
  stack: MergeStackInfo | null,
): { headline: string; detail: string | null } => {
  switch (blocked?.kind) {
    case "stack_layer_blocked":
      return stackBlockedCopy(stack);
    case "review_required":
      return {
        headline: "Review required",
        detail:
          blocked.requiredApprovals === null
            ? // A ruleset-imposed requirement: `branchProtectionRule` does not
              // cover it, so the count is genuinely unknown and is left unsaid
              // rather than guessed.
              "At least one approving review is required by reviewers with write access."
            : `At least ${plural(blocked.requiredApprovals, "approving review")} ${
                blocked.requiredApprovals === 1 ? "is" : "are"
              } required by reviewers with write access.`,
      };
    case "changes_requested":
      return {
        headline: "Changes requested",
        detail: `${plural(blocked.count, "review")} requesting changes.`,
      };
    case "checks_failing":
      return {
        headline: "Required statuses must pass before merging",
        detail: `${plural(blocked.count, "failing check")}.`,
      };
    case "checks_pending":
      return {
        headline: "Required statuses must pass before merging",
        detail: `${plural(blocked.count, "pending check")}.`,
      };
    default:
      return {
        headline: "Merging is blocked",
        detail:
          "Requirements set by repository rules or branch protection are not met — see the pull request on GitHub.",
      };
  }
};

/* ------------------------------------------------------------ fixed strings */

/** GitHub's headline for an out-of-date branch (design §4). Reused by the update branch row. */
export const OUT_OF_DATE_HEADLINE = "This branch is out-of-date with the base branch";

/** GitHub's detail for an out-of-date branch (design §4). Reused by the update branch row. */
export const outOfDateDetail = (baseRefName: string): string =>
  `Merge the latest changes from ${baseRefName} into this branch.`;

/** One update method's strings: button label, menu title, explainer (design §4). */
export interface UpdateBranchMethodCopy {
  button: string;
  title: string;
  explainer: string;
}

export const UPDATE_BRANCH_METHOD_COPY: Readonly<
  Record<UpdateBranchMethod, UpdateBranchMethodCopy>
> = {
  MERGE: {
    button: "Update branch",
    title: "Update with merge commit",
    explainer: "The latest changes will be merged into this branch with a merge commit.",
  },
  REBASE: {
    button: "Update with rebase",
    title: "Update with rebase",
    explainer:
      "This pull request will be rebased on top of the latest changes and then force pushed.",
  },
};

/** Success toast after an update branch mutation (design §4, review ruling 4). */
export const updateBranchSuccessToast = (headRefName: string | null, baseRefName: string): string =>
  `Updated ${headRefName ?? "branch"} with ${baseRefName}`;

/** Toast when an update branch mutation is accepted by GitHub but hasn't landed in time. */
export const updateBranchPendingToast = (headRefName: string | null): string =>
  `GitHub is still updating ${headRefName ?? "branch"} — the new commits will appear shortly`;

/** Failure message when an update produces conflicts (design §4). */
export const updateBranchConflictMessage = (baseRefName: string): string =>
  `This branch has conflicts with ${baseRefName} — resolve them on GitHub or locally`;

/** GitHub's headline for a non-linear stack (design §5). */
export const STACK_REBASE_HEADLINE = "This stack is not linear";

export const REBASE_STACK_BUTTON = "Rebase stack";
export const REBASE_STACK_BUSY = "Rebasing…";
export const UPDATE_BRANCH_BUSY = "Updating…";

/** Formats the detail lines for a non-linear stack: at most 3, then "and N more" (design §5). */
export const stackRebaseLines = (
  behind: readonly { number: number; baseRefName: string }[],
): string[] => {
  const limit = 3;
  const lines = behind
    .slice(0, limit)
    .map((entry) => `#${entry.number} is behind ${entry.baseRefName}.`);
  if (behind.length > limit) {
    lines.push(`and ${behind.length - limit} more`);
  }
  lines.push(
    "Purr rebases in a temporary copy and force-pushes the branches together. Rewritten commits are unsigned.",
  );
  return lines;
};

/** Success toast after rebasing a stack (design §5). */
export const stackRebaseSuccessToast = (
  rebased: readonly number[],
  baseRefName: string,
): string => {
  if (rebased.length === 0) return "Rebased stack";
  if (rebased.length === 1) return `Rebased #${rebased[0]} onto ${baseRefName}`;
  return `Rebased #${rebased[0]}–#${rebased[rebased.length - 1]} onto ${baseRefName}`;
};

/** Failure message when a stack rebase produces conflicts (design §5). */
export const stackRebaseConflictMessage = (layerNumber: number, baseRefName: string): string =>
  `#${layerNumber} has conflicts with ${baseRefName} — resolve them on GitHub or locally`;

/** GitHub's line for a viewer who cannot merge. */
export const NO_WRITE_ACCESS =
  "Only those with write access to this repository can merge pull requests.";

/** §3.5: shown on the disabled split button before any request is made. */
export const OFFLINE_MERGE_DISABLED = "Offline — merging is disabled";

/** §3.9: the `PURR_NO_MERGE` kill switch's own read-only line. */
export const MERGE_DISABLED_HERE = "Merging from purr is disabled on this machine.";

/** Finding 6: a commit with a blank subject is not one purr will help you write. */
export const EMPTY_HEADLINE = "A commit title is required";

/** §3.4: the head moved while the box was open. */
export const HEAD_MOVED_NOTICE = "New commits since this box was opened — review them, then merge";
export const REFRESH_STALE_BUTTON = "Refresh";
export const REFRESH_STALE_BUSY = "Refreshing…";

/** §1.7: the repo deletes the head itself, so there is no checkbox. */
export const autoDeleteNotice = (headRefName: string | null): string =>
  `GitHub will delete ${headRefName ?? "the head branch"} after merging (repository setting).`;

export const DELETE_BRANCH_CHECKBOX = "Delete branch after merging";
export const DELETE_BRANCH_BUTTON = "Delete branch";
export const deletedBranchNotice = (headRefName: string | null): string =>
  `${headRefName ?? "The head branch"} was deleted.`;

/** §1.8: the queue banner that REPLACES the split button. */
export const mergeQueueNotice = (baseRefName: string): string =>
  `This repository merges ${baseRefName} through a merge queue`;

export const queuedPositionNotice = (position: number): string => `Queued — position ${position}`;

export const ENABLE_AUTO_MERGE_BUTTON = "Enable auto-merge";
export const CONFIRM_AUTO_MERGE_BUTTON = "Confirm auto-merge";
export const DISABLE_AUTO_MERGE_BUTTON = "Disable auto-merge";
export const AUTO_MERGE_REQUIREMENTS_NOTE =
  "This pull request will automatically merge once all requirements are met.";

/**
 * §5.4's "Copy" bullet: the split button's label for a stack merge, when
 * `merging.length > 1` — the bottom layer alone (`k === 1`) keeps today's
 * per-method copy instead (`MERGE_METHOD_COPY`). `size` is `merging.length`;
 * `baseRefName` is the STACK's own base (`MergeStackInfo.baseRefName`, the
 * trunk the whole stack lands on), not this PR's own (possibly intermediate)
 * base.
 */
export const stackMergeButtonLabel = (size: number, baseRefName: string): string =>
  `Merge ${plural(size, "pull request")} into ${baseRefName}`;

/** §5.4: the confirm step's list of PR numbers, in stack order (`merging` is
 * already ascending, this PR last) — `#1005, #1099`. */
export const stackMergeList = (numbers: number[]): string =>
  numbers.map((number) => `#${number}`).join(", ");

/**
 * Under the editor of a stack merge that lands more than one layer (async-merge
 * spec §4.2): the edited text becomes THIS PR's commit; the layers below it keep
 * GitHub's defaults.
 */
export const stackTopLayerNote = (self: number, lower: number[]): string =>
  `Applies to #${self}'s commit. ${lower.map((n) => `#${n}`).join(", ")} merge with GitHub's default messages.`;

/** The strip for a stack GitHub returned only part of (async-merge spec §3.1). */
export const INCOMPLETE_STACK = "GitHub didn't return the whole stack — merge it on GitHub";

/** In place of the editor for a queue action: the queue, not purr, writes the messages (§4.2). */
export const QUEUE_WRITES_MESSAGES = "The merge queue writes the commit messages.";

/** The merge queue's own actions and states (async-merge spec §4.7). */
export const MERGE_WHEN_READY = "Merge when ready";
export const CONFIRM_MERGE_WHEN_READY = "Confirm merge when ready";
export const ENQUEUE_EXPLAINER = "This pull request will be added to the merge queue.";
export const WHEN_READY_EXPLAINER =
  "This pull request will be added to the merge queue once all requirements are met.";
export const WILL_QUEUE_WHEN_READY = "Will be added to the merge queue when ready";
export const QUEUED_HEADLINE = "Queued to merge";
export const REMOVE_FROM_QUEUE = "Remove from queue";
/** "Position N in the <base> merge queue · about M min", leaving out what GitHub didn't give. */
export const queuedDetail = (
  position: number | null,
  base: string,
  seconds: number | null,
): string =>
  [
    position === null
      ? `In the ${base} merge queue`
      : `Position ${position} in the ${base} merge queue`,
    seconds === null ? null : `about ${Math.ceil(seconds / 60)} min`,
  ]
    .filter((part) => part !== null)
    .join(" · ");
export const stackWhenReady = (k: number): string => `Merge ${k} pull requests when ready`;
export const queueBehindDetail = (base: string): string =>
  `The merge queue tests it against the latest ${base}.`;

/** The bypass consent checkbox, its two buttons and its scope line (async-merge spec §4.3). */
export const BYPASS_CHECKBOX = "Merge without waiting for requirements to be met (bypass rules)";
export const BYPASS_BUTTON = "Bypass rules and merge";
export const BYPASS_CONFIRM = "Confirm bypass and merge";
/** `headline` is the strip's current blocker; `null` on a mergeable PR whose target has a queue. */
export const bypassScopeLine = (headline: string | null): string =>
  headline === null
    ? "Merges directly, without waiting for the merge queue."
    : `Merges without waiting for unmet requirements (currently: ${headline})`;

/** The confirmation's merge target moved (a stack retargeted) — §4.1. */
export const TARGET_CHANGED_NOTICE = "The merge target changed — review the box, then merge";

/** `HH:MM` in the reader's clock, for the operation notices (§4.4). */
const clockTime = (iso: string): string =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

/** Our own merge, still running on GitHub (§4.4). */
export const mergingInBackgroundSince = (startedAt: string): string =>
  `Merging in the background… (since ${clockTime(startedAt)})`;

/** A merge GitHub was already running when we asked (§4.4); GitHub gives no start time. */
export const adoptedInProgress = (
  number: number,
  method: MergeMethod | null,
  detectedAt: string,
): string =>
  `A merge of #${number} is already in progress (${
    method === null ? "method unknown" : method.toLowerCase()
  }, detected ${clockTime(detectedAt)})`;

/** A settled stack's per-layer outcomes, bottom layer first: "Merged #1. #2 failed: <message>." */
export const layerResults = (
  layers: { number: number; outcome: "merged" | "failed" | "open"; message?: string }[],
): string => {
  const merged = layers.filter((layer) => layer.outcome === "merged").map((l) => `#${l.number}`);
  const failed = layers
    .filter((layer) => layer.outcome === "failed")
    .map((l) => `#${l.number} failed${l.message === undefined ? "" : `: ${l.message}`}.`);
  const open = layers.filter((layer) => layer.outcome === "open").map((l) => `#${l.number}`);
  return [
    merged.length === 0 ? null : `Merged ${merged.join(", ")}.`,
    ...failed,
    open.length === 0 ? null : `${open.join(", ")} still open.`,
  ]
    .filter((part) => part !== null)
    .join(" ");
};

/** Neither GitHub's answer nor a later read settled whether the PR merged (§4.4). */
export const outcomeUnknown = (number: number): string =>
  `Couldn't confirm whether #${number} merged — check on GitHub`;

/** An old merge whose record names no server: there is none to check it on. */
export const outcomeUnknownServer = (number: number): string =>
  `Couldn't confirm whether #${number} merged. purr doesn't know which server this merge was on. Dismissing it applies to #${number} of this name on every server.`;

export const DISMISS = "Dismiss";

/** §5.4: the result strip/toast when the server's 90s poll budget ran out before
 * a terminal status — not an error, the box's own polling picks up the outcome. */
export const MERGING_IN_BACKGROUND = "Merging in the background…";

/** A merge GitHub refused after accepting it (async-merge spec §4.4). */
export const mergeFailed = (message: string, code?: MergeErrorCode): string => {
  if (code === "repository-moved") {
    return "This repository has moved — reopen the pull request";
  }
  if (code === "rate-limited") {
    return "GitHub rate limit reached — try again later";
  }
  return `Merge failed: ${message}`;
};

/** §1.3: auto-merge notice line. */
export const autoMergeNotice = (login: string | null, method: MergeMethod | null): string =>
  `Auto-merge enabled${login === null ? "" : ` by ${login}`}${
    method === null ? "" : ` (${method.toLowerCase()})`
  }`;

export const autoMergeEnabledToast = (input: { number: number; method: MergeMethod }): string =>
  `Auto-merge enabled for #${input.number} (${input.method.toLowerCase()})`;

export const mergeWhenReadyToast = (input: { number: number }): string =>
  `#${input.number} will be added to the merge queue when ready`;

export const autoMergeDisabledToast = (input: { number: number }): string =>
  `Auto-merge disabled for #${input.number}`;

export const removedFromQueueToast = (input: { number: number }): string =>
  `Removed #${input.number} from the merge queue`;

/** §3.6: the confirm step names its target, because purr's tab strip shows many PRs. */
export const mergeTargetLine = (input: {
  headRefName: string | null;
  baseRefName: string;
  repoPath: string;
}): string => `${input.headRefName ?? "this branch"} → ${input.baseRefName} in ${input.repoPath}`;

/** The editor's two field labels — a commit message, not Markdown (§1.2). */
export const COMMIT_TITLE_LABEL = "Commit title";
export const COMMIT_MESSAGE_LABEL = "Extended description";
export const RESET_TO_DEFAULT = "Reset to default";
export const CANCEL = "Cancel";

/** The toast a landed merge shows (§3.8 step 4). */
export const mergedToast = (input: {
  number: number;
  baseRefName: string;
  mergeCommitOid: string | null;
}): string =>
  `Merged #${input.number} into ${input.baseRefName}${
    input.mergeCommitOid === null ? "" : ` (${input.mergeCommitOid.slice(0, 7)})`
  }`;
