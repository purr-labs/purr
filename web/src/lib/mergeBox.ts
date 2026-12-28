// The merge box's pure view-model: `MergeBoxPayload` + the box's own UI state →
// exactly what `MergeBox.tsx` renders. Every render and every component test goes
// through this, so "what the box shows" is testable without a DOM and cannot
// diverge between the two.
//
// It decides NOTHING about whether a merge may happen. The server offers the
// start actions (`payload.startActions`, each with a pin it recomputes before
// acting — async-merge spec §3.2–§3.3); this picks which offered action the box
// presents, and folds in the reasons only the CLIENT knows about — being offline,
// a request already in flight, the head having moved under the open editor, a
// merge operation still running — into a disabled state with a stated reason.

import type {
  EnableAutoMergeRequestBody,
  MergeBoxPayload,
  MergeCommitDefaults,
  MergeMethod,
  MergeOperationView,
  MergeRequestBody,
  MergeStartAction,
  MergeStackInfo,
} from "@purr/api-types";

import {
  BYPASS_BUTTON,
  BYPASS_CHECKBOX,
  BYPASS_CONFIRM,
  AUTO_MERGE_REQUIREMENTS_NOTE,
  CANCEL,
  CONFIRM_AUTO_MERGE_BUTTON,
  CONFIRM_MERGE_WHEN_READY,
  DISABLE_AUTO_MERGE_BUTTON,
  ENQUEUE_EXPLAINER,
  MERGE_WHEN_READY,
  QUEUED_HEADLINE,
  QUEUE_WRITES_MESSAGES,
  WHEN_READY_EXPLAINER,
  WILL_QUEUE_WHEN_READY,
  DELETE_BRANCH_CHECKBOX,
  EMPTY_HEADLINE,
  ENABLE_AUTO_MERGE_BUTTON,
  HEAD_MOVED_NOTICE,
  INCOMPLETE_STACK,
  MERGE_DISABLED_HERE,
  MERGE_METHOD_COPY,
  NO_WRITE_ACCESS,
  OFFLINE_MERGE_DISABLED,
  OUT_OF_DATE_HEADLINE,
  STACK_REBASE_HEADLINE,
  TARGET_CHANGED_NOTICE,
  adoptedInProgress,
  autoDeleteNotice,
  autoMergeNotice,
  bypassScopeLine,
  deletedBranchNotice,
  layerResults,
  mergeFailed,
  mergeQueueNotice,
  mergeStripCopy,
  mergeTargetLine,
  mergingInBackgroundSince,
  outOfDateDetail,
  outcomeUnknown,
  outcomeUnknownServer,
  queueBehindDetail,
  queuedDetail,
  stackMergeButtonLabel,
  stackMergeList,
  stackRebaseLines,
  stackTopLayerNote,
  stackWhenReady,
  type MergeMethodCopy,
  type MergeStripCopy,
} from "./mergeCopy.ts";

/** The box's own component state — everything the user has touched. */
export interface MergeBoxUi {
  /** Which method is selected; null means "not chosen yet, use GitHub's default". */
  method: MergeMethod | null;
  /** True once step 1 has been taken: the editor is showing and Confirm exists. */
  expanded: boolean;
  /** Edited title/message per method, absent until the user actually types. */
  edits: Partial<Record<MergeMethod, Partial<MergeCommitDefaults>>>;
  deleteBranch: boolean;
  /** False during the 300ms arming window after expansion (§3.1). */
  armed: boolean;
  /** A merge (or branch deletion) is in flight — from `useInflight`, not local state. */
  busy: boolean;
  /** `useGithubReachable()` — the same verdict the offline chip renders (§3.5). */
  online: boolean;
  /** `useStatus().data.headMoved` — new commits landed since the box was read (§3.4). */
  headMoved: boolean;
  /**
   * The `headRefOid` the expanded editor was opened for — §3.4's other half, and
   * the one this box originally got wrong.
   *
   * `headMoved` is the POLLER's signal, and it is not the same fact: a box can be
   * refetched (after a 409 `head_moved`, or on an `updatedAt` change) and come back
   * describing a NEW head while the poller still reports no drift, because the
   * poller's baseline was reseeded by the very mutation that failed. Without this
   * pin, the sequence Confirm → 409 `head_moved` → refetch → Confirm left the
   * second click merging a head whose diff was never in the session — the exact
   * "merge whatever is at head now" this design exists to make unrepresentable.
   *
   * Deliberately NOT cleared by `collapse()`: the notice has to survive the
   * collapse so the user can see WHY the editor shut, and the only thing that
   * clears it is pressing step 1 again, which re-records the current head. That is
   * §3.4's "collapses to step 1 … review them, then merge", exactly.
   */
  openedForHeadOid: string | null;
  /**
   * The box query is in flight. Confirm re-arms only once a refetch SETTLES (§4.3),
   * never on the invalidate that started it — otherwise the window between a
   * refusal and its refetch is a live Confirm pointed at data purr knows is stale.
   */
  refetching: boolean;
  /**
   * The offer the open confirmation was captured for (async-merge spec §4.1):
   * step 1 records the selected action and its pin, and Confirm sends THAT pin.
   * The confirmation is stale the moment the server stops offering the action
   * or offers it under a different pin — even with the same head.
   */
  snapshot: MergeConfirmSnapshot | null;
  /**
   * The `bypass_merge` offer's pin at the moment the checkbox was checked;
   * `null` = unchecked (§4.3). Stored as the pin, not a boolean, so consent
   * lapses by itself when the blocker it was given for changes — even while
   * the box is collapsed and nothing else was touched.
   */
  bypassConsentPin: string | null;
  /** The merge target moved under the open confirmation (a stack retargeted, §4.1). */
  targetChanged: boolean;
}

/** What step 1 captured: which PR, which offered action, and that offer's pin. */
export interface MergeConfirmSnapshot {
  /** The PR's locator. */
  prKey: string;
  action: MergeStartAction;
  pin: string;
}

/** The operation notice above the box (async-merge spec §4.4). */
export interface MergeOperationNotice {
  op: MergeOperationView;
  tone: "neutral" | "warning" | "blocked";
  text: string;
  lines: string[];
  dismissible: boolean;
  link: string | null;
  role: "status" | "alert";
}

/** One row of the method chooser menu. */
export interface MergeMethodRow {
  method: MergeMethod;
  label: string;
  title: string;
  explainer: string;
  selected: boolean;
}

/** The commit-message editor, present only for `MERGE`/`SQUASH` after step 1 (§1.2). */
export interface MergeEditorView {
  headline: string;
  body: string;
  /** Whether the user has edited either field away from GitHub's default. */
  dirty: boolean;
}

export interface ActionPresentationRow {
  caret: boolean;
  hasEditor: boolean;
  branchCheckbox: boolean;
  danger: boolean;
  route: "merge" | "auto";
  buttonLabel: (ctx: {
    methodCopy: MergeMethodCopy;
    stack: MergeStackInfo | null;
    target: string;
  }) => string;
  confirmLabel: (ctx: { methodCopy: MergeMethodCopy }) => string;
  explainer: (ctx: { methodCopy: MergeMethodCopy; commitCount: number }) => string;
  confirmAccessibleName: (ctx: {
    methodCopy: MergeMethodCopy;
    prNumber: number;
    target: string;
  }) => string;
}

export const ACTION_PRESENTATION: Record<MergeStartAction, ActionPresentationRow> = {
  merge: {
    caret: true,
    hasEditor: true,
    branchCheckbox: true,
    danger: false,
    route: "merge",
    buttonLabel: ({ methodCopy, stack, target }) =>
      stack !== null && stack.merging.length > 1
        ? stackMergeButtonLabel(stack.merging.length, target)
        : methodCopy.button,
    confirmLabel: ({ methodCopy }) => methodCopy.confirm,
    explainer: ({ methodCopy, commitCount }) => methodCopy.explainer(commitCount),
    confirmAccessibleName: ({ methodCopy, prNumber, target }) =>
      `${methodCopy.confirm} — #${prNumber} into ${target}`,
  },
  bypass_merge: {
    caret: true,
    hasEditor: true,
    branchCheckbox: true,
    danger: true,
    route: "merge",
    buttonLabel: () => BYPASS_BUTTON,
    confirmLabel: () => BYPASS_CONFIRM,
    explainer: ({ methodCopy, commitCount }) => methodCopy.explainer(commitCount),
    confirmAccessibleName: ({ methodCopy, prNumber, target }) =>
      `${BYPASS_CONFIRM} (${methodCopy.title.toLowerCase()}) — #${prNumber} into ${target}`,
  },
  enable_auto_merge: {
    caret: true,
    hasEditor: true,
    branchCheckbox: false,
    danger: false,
    route: "auto",
    buttonLabel: () => ENABLE_AUTO_MERGE_BUTTON,
    confirmLabel: () => CONFIRM_AUTO_MERGE_BUTTON,
    explainer: ({ methodCopy, commitCount }) => methodCopy.explainer(commitCount),
    confirmAccessibleName: ({ methodCopy, prNumber, target }) =>
      `${CONFIRM_AUTO_MERGE_BUTTON} (${methodCopy.title.toLowerCase()}) — #${prNumber} into ${target}`,
  },
  enqueue: {
    caret: false,
    hasEditor: false,
    branchCheckbox: false,
    danger: false,
    route: "merge",
    buttonLabel: ({ stack }) =>
      stack !== null && stack.merging.length > 1
        ? stackWhenReady(stack.merging.length)
        : MERGE_WHEN_READY,
    confirmLabel: () => CONFIRM_MERGE_WHEN_READY,
    explainer: () => ENQUEUE_EXPLAINER,
    confirmAccessibleName: ({ prNumber, target }) =>
      `${CONFIRM_MERGE_WHEN_READY} — #${prNumber} into ${target}`,
  },
  merge_when_ready: {
    caret: false,
    hasEditor: false,
    branchCheckbox: false,
    danger: false,
    route: "auto",
    buttonLabel: () => MERGE_WHEN_READY,
    confirmLabel: () => CONFIRM_MERGE_WHEN_READY,
    explainer: () => WHEN_READY_EXPLAINER,
    confirmAccessibleName: ({ prNumber, target }) =>
      `${CONFIRM_MERGE_WHEN_READY} — #${prNumber} into ${target}`,
  },
};

export interface ActionPresentation {
  action: MergeStartAction;
  caret: boolean;
  hasEditor: boolean;
  branchCheckbox: boolean;
  danger: boolean;
  route: "merge" | "auto";
  buttonLabel: string;
  confirmLabel: string;
  explainer: string;
  confirmAccessibleName: string;
}

/** What the box renders. `kind` is which of the four shapes it is in. */
export interface MergeBoxView {
  kind: "merge" | "post-merge" | "queue" | "read-only";
  strip: MergeStripCopy;
  /** The one line under a read-only box: no write access, or the kill switch. */
  notice: string | null;
  methods: MergeMethodRow[];
  selected: MergeMethod;
  /** The selected method's explainer, rendered under the split button as GitHub does. */
  explainer: string;
  /** Presentation row for the selected start action, or null when none is offered. */
  presentation: ActionPresentation | null;
  /** `<head> → <base> in owner/repo`, under Confirm. */
  targetLine: string;
  /** Absent for `REBASE`, while collapsed, and for an action whose messages
   * GitHub or the queue writes. */
  editor: MergeEditorView | null;
  /** Whether auto-merge can be disabled right now. */
  canDisableAutoMerge: boolean;
  /** The note under the editor of a stack merge landing more than one layer:
   * the text applies to this PR's commit only (async-merge spec §4.2). */
  editorNote: string | null;
  /** The confirm step's PR list, in stack order — present only when
   * `stack.merging.length > 1` (§5.4's "Copy" bullet); the bottom layer alone
   * (`length === 1`) confirms exactly like a non-stacked PR. */
  stackMergeNumbers: string | null;
  /** Whether step 1's split button can be pressed at all. */
  canStart: boolean;
  /** Whether Confirm can send right now (expanded, armed, still mergeable, online, idle). */
  canConfirm: boolean;
  /** Why the button is disabled — stated, never left to the user to infer. */
  disabledReason: string | null;
  /** The delete-branch affordance: a checkbox, a note, or nothing. */
  branch:
    | { kind: "checkbox"; label: string; checked: boolean }
    | { kind: "note"; text: string }
    | { kind: "button"; label: string }
    | null;
  /** The merge-queue banner that REPLACES the split button (§1.8). */
  queueNotice: string | null;
  /** The informational auto-merge line (§1.6). */
  autoMergeNotice: string | null;
  /** Its sub-line; none for merge when ready, whose line already says it all (§4.7). */
  autoMergeDetail: string | null;
  /** §3.4's "new commits since this box was opened" warning. */
  staleNotice: string | null;
  /** Whether `.merge-stale` offers an inline Refresh button to adopt upstream commits. */
  canRefreshStaleHead: boolean;
  /** The offered start action the box presents, or `null` when none is offered. */
  selectedAction: MergeStartAction | null;
  /** The bypass consent checkbox (§4.3). `scopeLine` is set only while consent holds. */
  bypass: { offered: boolean; checked: boolean; label: string; scopeLine: string | null };
  /** "Disable auto-merge", or GitHub's **Cancel** for merge when ready (§4.7). */
  disableAutoMergeLabel: string;
  /** Remove from queue: immediate, no confirm step, as on GitHub (§4.7). */
  canDequeue: boolean;
  /** Update branch row: headline and lines (empty when gate is behind, design §4). */
  updateBranch: null | { headline: string | null; lines: string[] };
  /** Rebase stack row: headline and behind lines (design §5). */
  stackRebase: null | { headline: string; lines: string[] };
  operationNotice: MergeOperationNotice | null;
  /** A running op or an undismissed unknown outcome replaces the start surface (§4.4). */
  startHidden: boolean;
  targetChangedNotice: string | null;
}

/** The server's offer for `action`, if it makes one. */
const offerFor = (payload: MergeBoxPayload, action: MergeStartAction) =>
  payload.startActions.find((offer) => offer.action === action);

/**
 * Whether the bypass consent still stands: the box was checked for the offer
 * the server makes NOW. The bypass pin covers the gate and the blocker's kind,
 * so a changed blocker withdraws consent without anyone touching the box.
 */
export const bypassConsentValid = (payload: MergeBoxPayload, ui: MergeBoxUi): boolean =>
  ui.bypassConsentPin !== null && offerFor(payload, "bypass_merge")?.pin === ui.bypassConsentPin;

/** Whether the server still offers the captured action under the captured pin (§4.1). */
export const snapshotStillValid = (
  payload: MergeBoxPayload,
  snapshot: MergeConfirmSnapshot,
): boolean => offerFor(payload, snapshot.action)?.pin === snapshot.pin;

/**
 * Which offered start action the box presents: a standing bypass consent wins,
 * then a direct merge, then auto-merge. `null` when the server offers none of
 * them — the button is then disabled with the strip's reason.
 */
export const selectedActionFor = (
  payload: MergeBoxPayload,
  ui: MergeBoxUi,
): MergeStartAction | null => {
  if (bypassConsentValid(payload, ui)) return "bypass_merge";
  if (offerFor(payload, "merge") !== undefined) return "merge";
  if (offerFor(payload, "enable_auto_merge") !== undefined) return "enable_auto_merge";
  if (offerFor(payload, "enqueue") !== undefined) return "enqueue";
  if (offerFor(payload, "merge_when_ready") !== undefined) return "merge_when_ready";
  return null;
};

const ACTIVE_STATES: ReadonlySet<MergeOperationView["state"]> = new Set(["submitting", "pending"]);

/**
 * The operation notice, from the op records alone (async-merge spec §4.4): a
 * running op first, else the newest unacknowledged failure or unknown outcome.
 * `observed` ops say nothing — the lifecycle already shows what GitHub did.
 * Box-free, so a notice survives a box GitHub could not be asked for.
 */
export const operationNotices = (
  operations: MergeOperationView[],
  pr: {
    /** Absent while the tab is still opening: the operation shown names its own. */
    number?: number;
    /** The PR's locator: what an operation names its PR by. */
    locator: string;
    /**
     * The PR's page (GitHub's own URL, else one built on the host's origin); null while unknown.
     * The operation shown links to the page the server recorded with it first.
     */
    url?: string | null;
  },
): MergeOperationNotice | null => {
  const mine = operations.filter((op) => op.locator === pr.locator && op.origin !== "observed");
  const active = mine.find((op) => ACTIVE_STATES.has(op.state));
  if (active !== undefined) {
    return {
      op: active,
      tone: "neutral",
      text:
        active.origin === "adopted"
          ? adoptedInProgress(
              pr.number ?? active.number,
              active.adopted?.method ?? null,
              active.detectedAt ?? active.startedAt,
            )
          : mergingInBackgroundSince(active.startedAt),
      lines: [],
      dismissible: false,
      link: null,
      role: "status",
    };
  }
  const unsettled = mine
    .filter((op) => !op.acked && (op.state === "failed" || op.state === "outcome_unknown"))
    .toSorted((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (unsettled === undefined) return null;
  if (unsettled.state === "failed") {
    return {
      op: unsettled,
      tone: "blocked",
      text: mergeFailed(
        unsettled.result?.message ?? "GitHub refused the merge",
        unsettled.result?.code,
      ),
      lines: unsettled.layers === null ? [] : [layerResults(unsettled.layers)],
      dismissible: true,
      link: null,
      role: "alert",
    };
  }
  const number = pr.number ?? unsettled.number;
  return {
    op: unsettled,
    tone: "warning",
    text: unsettled.serverUnknown ? outcomeUnknownServer(number) : outcomeUnknown(number),
    lines: [],
    dismissible: true,
    // This PR may not be the one that merge was of, so neither page is offered as if it were.
    link: unsettled.serverUnknown ? null : (unsettled.url ?? pr.url ?? null),
    role: "alert",
  };
};

/** A running op, or an unknown outcome nobody has dismissed, hides the start actions (§4.4). */
const blocksStart = (notice: MergeOperationNotice | null): boolean =>
  notice !== null && (ACTIVE_STATES.has(notice.op.state) || notice.op.state === "outcome_unknown");

/** GitHub's default message for `method`, with the user's edits laid over it. */
export const editorValues = (
  payload: MergeBoxPayload,
  ui: MergeBoxUi,
  method: MergeMethod,
): MergeEditorView | null => {
  // REBASE has no editor at all: its commits keep their own messages, and the
  // mutation ignores `commitHeadline`/`commitBody` for that method (§1.2).
  if (method === "REBASE") return null;
  const defaults = payload.defaults[method];
  const edits = ui.edits[method] ?? {};
  return {
    headline: edits.headline ?? defaults.headline,
    body: edits.body ?? defaults.body,
    // Dirty means "the user typed here", not "the text differs" — retyping the
    // default by hand still counts, which is what keeps a method switch from
    // silently discarding deliberate work (§1.2).
    dirty: edits.headline !== undefined || edits.body !== undefined,
  };
};

/**
 * Which method is effectively selected: the user's pick, else GitHub's own
 * per-viewer default, narrowed to what the repo still allows. A pick the repo has
 * since stopped allowing falls back rather than being sent and rejected.
 */
export const selectedMethod = (payload: MergeBoxPayload, ui: MergeBoxUi): MergeMethod => {
  if (ui.method !== null && payload.methods.includes(ui.method)) return ui.method;
  return payload.methods.includes(payload.defaultMethod)
    ? payload.defaultMethod
    : (payload.methods[0] ?? "MERGE");
};

/**
 * The disabled reason, in the order the user needs to hear them. The kill switch
 * and missing write access come first because they are not going to change; being
 * offline next because it explains everything below it; then the head having
 * moved, which is the one the user can act on immediately; then the gate itself.
 *
 * Returning null means the button is live.
 */
const startDisabledReason = (
  payload: MergeBoxPayload,
  ui: MergeBoxUi,
  selectedAction: MergeStartAction | null,
): string | null => {
  if (payload.mergeDisabled) return MERGE_DISABLED_HERE;
  if (!payload.writeAccess) return NO_WRITE_ACCESS;
  if (!ui.online) return OFFLINE_MERGE_DISABLED;
  if (ui.headMoved) return HEAD_MOVED_NOTICE;
  if (selectedAction === null) {
    const strip = stripFor(payload);
    return strip.detail ?? strip.headline;
  }
  return null;
};

/**
 * Whether the box's CURRENT payload describes a different head than the one the
 * expanded editor was opened for (§3.4). See `MergeBoxUi.openedForHeadOid` for why
 * this is not the same question as `ui.headMoved`.
 *
 * Exported so both the collapse effect and the view read one definition — a second
 * copy of this comparison is exactly how the two could come to disagree about
 * whether Confirm may send.
 */
export const headMovedUnderEditor = (payload: MergeBoxPayload, ui: MergeBoxUi): boolean =>
  ui.openedForHeadOid !== null && ui.openedForHeadOid !== payload.headRefOid;

/**
 * Whether the commit subject the editor is showing is empty. `REBASE` has no
 * subject at all, so it is never empty by this measure.
 *
 * A commit with a blank subject is one git will not let you write interactively,
 * and it renders as an empty row in every log and blame from then on. The server
 * refuses it too (`asMergeBody`) — this is the half that stops the user finding out
 * only after pressing Confirm on an irreversible action.
 */
export const commitHeadlineEmpty = (payload: MergeBoxPayload, ui: MergeBoxUi): boolean => {
  const editor = editorValues(payload, ui, selectedMethod(payload, ui));
  return editor !== null && editor.headline.trim() === "";
};

const stripFor = (payload: MergeBoxPayload): MergeStripCopy =>
  // A stack GitHub returned only part of offers nothing (§3.1); say why,
  // rather than whatever the PR's own gate would say about itself.
  payload.prState === "OPEN" && payload.stack !== null && !payload.stack.complete
    ? { headline: INCOMPLETE_STACK, detail: null, tone: "warning" }
    : mergeStripCopy(payload.gate, {
        baseRefName: payload.baseRefName,
        headRefName: payload.headRefName,
        counts: payload.checkCounts,
        blocked: payload.blocked,
        stack: payload.stack,
      });

/**
 * The strip on a queued target (§4.7): a PR in the queue reads "Queued to merge"
 * with its place and GitHub's estimate; a PR behind its base is fine to queue,
 * since the queue tests it against the latest base.
 */
const queueAwareStrip = (
  payload: MergeBoxPayload,
  strip: MergeStripCopy,
  estimateSeconds: number | null,
): MergeStripCopy => {
  if (!payload.queueTarget || payload.prState !== "OPEN") return strip;
  if (payload.inQueue !== null) {
    return {
      headline: QUEUED_HEADLINE,
      detail: queuedDetail(payload.inQueue.position, payload.effectiveTarget, estimateSeconds),
      tone: "neutral",
    };
  }
  return payload.gate === "behind"
    ? { ...strip, detail: queueBehindDetail(payload.effectiveTarget) }
    : strip;
};

/**
 * The whole view. `number`/`locator`/`repoPath`/`commitCount` come from the session
 * rather than the payload: the box says which PR it is about (§3.6) and spells out
 * the commit count in GitHub's explainer (§1.1), neither of which is a fact about
 * mergeability worth a second wire field.
 */
export const mergeBoxView = (
  payload: MergeBoxPayload,
  ui: MergeBoxUi,
  pr: {
    locator: string;
    repoPath: string;
    number: number;
    commitCount: number;
    /** The poller's estimate for this PR's queue entry, in seconds (§3.10). */
    queueEstimateSeconds?: number | null;
    /** The PR's page, for an unknown outcome's link (`operationNotices`). */
    url?: string | null;
  },
  operations: MergeOperationView[] = [],
): MergeBoxView => {
  const strip = queueAwareStrip(payload, stripFor(payload), pr.queueEstimateSeconds ?? null);
  const selected = selectedMethod(payload, ui);
  const copy = MERGE_METHOD_COPY[selected];
  // A PR the poller has just seen merge or close offers nothing, whatever the
  // (older) payload's offers say.
  const selectedAction = payload.prState === "OPEN" ? selectedActionFor(payload, ui) : null;
  // A cancellation is never blocked by a merge in flight (§3.2): only its own
  // request disables the button, which the component reads from its own key.
  const canDisableAutoMerge = payload.cancelActions.includes("disable_auto_merge") && ui.online;
  const operationNotice = operationNotices(operations, pr);
  const disabledReason = startDisabledReason(payload, ui, selectedAction);
  const bypassOffered =
    payload.prState === "OPEN" && offerFor(payload, "bypass_merge") !== undefined;
  const snapshotValid =
    ui.snapshot !== null &&
    ui.snapshot.action === selectedAction &&
    snapshotStillValid(payload, ui.snapshot);
  // Where the merge lands, as the server resolved it (§3.1) — never rebuilt here.
  const target = payload.effectiveTarget;
  // GitHub's async merge endpoint (§5.4) merges this PR AND every unmerged layer
  // below it together — `k === 1` (the bottom layer alone, or a non-stacked PR)
  // confirms exactly like today; only `k > 1` gets the stack-flavoured copy.
  const stack = payload.stack;
  const headUnderEditorMoved = headMovedUnderEditor(payload, ui);
  const merged = payload.prState === "MERGED";
  // A standing bypass consent on a queued target reveals the split button in its
  // bypass form beside the queue banner (§4.3).
  const queued = payload.queueTarget && selectedAction === null;

  // A CLOSED PR is read-only, not a merge box with a disabled button: there is no
  // gesture purr offers for it (reopening is a PR edit, outside the sanctioned
  // scope), so offering a greyed-out **Squash and merge** would suggest one.
  const kind: MergeBoxView["kind"] = merged
    ? "post-merge"
    : queued
      ? "queue"
      : payload.mergeDisabled || !payload.writeAccess || payload.prState === "CLOSED"
        ? "read-only"
        : "merge";

  const presentation: ActionPresentation | null =
    selectedAction !== null
      ? {
          action: selectedAction,
          caret: ACTION_PRESENTATION[selectedAction].caret,
          hasEditor: ACTION_PRESENTATION[selectedAction].hasEditor,
          branchCheckbox: ACTION_PRESENTATION[selectedAction].branchCheckbox,
          danger: ACTION_PRESENTATION[selectedAction].danger,
          route: ACTION_PRESENTATION[selectedAction].route,
          buttonLabel: ACTION_PRESENTATION[selectedAction].buttonLabel({
            methodCopy: copy,
            stack,
            target,
          }),
          confirmLabel: ACTION_PRESENTATION[selectedAction].confirmLabel({ methodCopy: copy }),
          explainer: ACTION_PRESENTATION[selectedAction].explainer({
            methodCopy: copy,
            commitCount: pr.commitCount,
          }),
          confirmAccessibleName: ACTION_PRESENTATION[selectedAction].confirmAccessibleName({
            methodCopy: copy,
            prNumber: pr.number,
            target,
          }),
        }
      : null;

  // Only meaningful once the editor is open — a collapsed box has no subject to be
  // empty, and reporting one would disable step 1 for no reason the user can see.
  // Only for an action that sends commit text: a queue confirm carries none, so
  // a title left blank in an earlier edit must not block it (§4.7).
  const headlineEmpty =
    ui.expanded &&
    presentation !== null &&
    presentation.hasEditor &&
    commitHeadlineEmpty(payload, ui);

  const explainer = presentation !== null ? presentation.explainer : copy.explainer(pr.commitCount);

  return {
    kind,
    strip,
    notice: payload.mergeDisabled
      ? MERGE_DISABLED_HERE
      : payload.writeAccess
        ? null
        : NO_WRITE_ACCESS,
    methods: payload.methods.map((method) => ({
      method,
      label: MERGE_METHOD_COPY[method].button,
      title: MERGE_METHOD_COPY[method].title,
      explainer: MERGE_METHOD_COPY[method].explainer(pr.commitCount),
      selected: method === selected,
    })),
    selected,
    explainer,
    presentation,
    canDisableAutoMerge,
    targetLine: mergeTargetLine({
      headRefName: payload.headRefName,
      baseRefName: target,
      repoPath: pr.repoPath,
    }),
    // Every action whose text the user writes shows the editor, stacked PRs
    // included: the merge endpoint takes this PR's commit text, and the layers
    // below keep GitHub's defaults, which the note says (async-merge §4.2).
    editor:
      ui.expanded && presentation !== null && presentation.hasEditor
        ? editorValues(payload, ui, selected)
        : null,
    editorNote:
      ui.expanded && stack !== null && selectedAction === "enqueue"
        ? QUEUE_WRITES_MESSAGES
        : ui.expanded &&
            stack !== null &&
            stack.mergeSet.length > 1 &&
            selected !== "REBASE" &&
            presentation !== null &&
            presentation.hasEditor
          ? stackTopLayerNote(
              pr.number,
              stack.mergeSet.slice(0, -1).map((layer) => layer.number),
            )
          : null,
    stackMergeNumbers:
      stack !== null && stack.merging.length > 1 ? stackMergeList(stack.merging) : null,
    // Deliberately NOT gated on `headMovedUnderEditor`: pressing step 1 again is
    // precisely how the user accepts a new head, so blocking it would leave them
    // with a permanently dead box and no way out (§3.4 says "collapses to step 1",
    // which only means anything if step 1 still works).
    canStart:
      kind === "merge" &&
      disabledReason === null &&
      !ui.busy &&
      selectedAction !== null &&
      !blocksStart(operationNotice),
    // Every condition for step 1, PLUS the five that only apply to step 2: the
    // editor must be open, the 300ms arming window must have passed (§3.1), the box
    // must not be mid-refetch (§4.3 — re-arm on SETTLE, not on the invalidate), the
    // head must still be the one this editor was opened for (§3.4), and the server
    // must still offer the captured action under the captured pin (async §4.1). `busy` is
    // `useInflight(mergeKey)` — the same fact that makes a duplicate request
    // impossible, so the button and the guard cannot disagree.
    canConfirm:
      kind === "merge" &&
      disabledReason === null &&
      !ui.busy &&
      ui.expanded &&
      ui.armed &&
      !ui.refetching &&
      !headUnderEditorMoved &&
      !headlineEmpty &&
      selectedAction !== null &&
      !blocksStart(operationNotice) &&
      snapshotValid,
    disabledReason: headUnderEditorMoved
      ? HEAD_MOVED_NOTICE
      : headlineEmpty
        ? EMPTY_HEADLINE
        : disabledReason,
    branch:
      presentation !== null && !presentation.branchCheckbox
        ? payload.branchDeletion.automatic
          ? { kind: "note", text: autoDeleteNotice(payload.headRefName) }
          : null
        : branchAffordance(payload, ui),
    // The banner stays beside a bypass-form split button on a queued target (§4.3).
    // A queue action replaces it with its own button and explainer, and a PR in
    // the queue says so in the strip (§4.7).
    queueNotice:
      payload.queueTarget &&
      !merged &&
      (presentation === null || presentation.hasEditor) &&
      payload.inQueue === null &&
      payload.autoMerge === null
        ? mergeQueueNotice(target)
        : null,
    autoMergeNotice:
      payload.autoMerge === null
        ? null
        : payload.queueTarget
          ? WILL_QUEUE_WHEN_READY
          : autoMergeNotice(payload.autoMerge.login, payload.autoMerge.mergeMethod),
    autoMergeDetail:
      payload.autoMerge === null || payload.queueTarget ? null : AUTO_MERGE_REQUIREMENTS_NOTE,
    // Only worth saying on an actionable open box (`merge` or `queue`): after a
    // merge, on a closed PR, or on a read-only box (`PURR_NO_MERGE` / no write
    // access) there is no merge gesture to warn before. Survives the collapse
    // `headMovedUnderEditor` triggers so the user sees WHY the editor shut.
    staleNotice:
      (ui.headMoved || headUnderEditorMoved) && (kind === "merge" || kind === "queue")
        ? HEAD_MOVED_NOTICE
        : null,
    canRefreshStaleHead: ui.headMoved && (kind === "merge" || kind === "queue") && ui.online,
    selectedAction,
    disableAutoMergeLabel: payload.queueTarget ? CANCEL : DISABLE_AUTO_MERGE_BUTTON,
    canDequeue: payload.cancelActions.includes("dequeue") && ui.online,
    updateBranch:
      payload.updateBranchOffered && payload.prState === "OPEN" && ui.online
        ? {
            headline: payload.gate === "behind" ? null : OUT_OF_DATE_HEADLINE,
            lines: payload.gate === "behind" ? [] : [outOfDateDetail(payload.baseRefName)],
          }
        : null,
    stackRebase:
      payload.stackRebase !== null && payload.prState === "OPEN" && ui.online
        ? {
            headline: STACK_REBASE_HEADLINE,
            lines: stackRebaseLines(payload.stackRebase.behind),
          }
        : null,
    bypass: {
      offered: bypassOffered,
      checked: selectedAction === "bypass_merge",
      label: BYPASS_CHECKBOX,
      // While checked, the strip keeps the real blocker and this line names what
      // is being skipped: the blocker, or — on a mergeable PR — the queue (§4.3).
      scopeLine:
        selectedAction === "bypass_merge"
          ? bypassScopeLine(payload.queueTarget && payload.canMerge ? null : strip.headline)
          : null,
    },
    operationNotice,
    startHidden: blocksStart(operationNotice),
    targetChangedNotice:
      ui.targetChanged && (kind === "merge" || kind === "queue") ? TARGET_CHANGED_NOTICE : null,
  };
};

/**
 * The head branch's affordance, per §1.7: the repo's own setting means a note
 * (nothing to opt into), a merged PR with a surviving head means the retry button,
 * an open PR with a deletable head means the unchecked-by-default checkbox, and a
 * fork head or an already-gone branch means nothing at all.
 */
const branchAffordance = (payload: MergeBoxPayload, ui: MergeBoxUi): MergeBoxView["branch"] => {
  const { branchDeletion, headRefName } = payload;
  if (payload.prState === "MERGED") {
    if (branchDeletion.headRefDeleted)
      return { kind: "note", text: deletedBranchNotice(headRefName) };
    // The post-merge button offers exactly what the pre-merge checkbox offered —
    // `offered`, not a shorter hand-rolled condition. It used to check only `fork`,
    // so a repo that deletes the head itself, or a head that IS the default branch,
    // got a button whose route would (now) refuse it.
    if (!branchDeletion.offered) return null;
    return { kind: "button", label: "Delete branch" };
  }
  if (branchDeletion.automatic) return { kind: "note", text: autoDeleteNotice(headRefName) };
  // §5.4: never offered for a stack merge — GitHub is rebasing the layer above
  // onto trunk at that moment (`MergeBranchDeletion.reason: "stack"`). The server
  // already sends `offered: false` for this case, so `!branchDeletion.offered`
  // below would catch it too; checked explicitly so the view-model states the
  // rule itself rather than leaning on an invariant it cannot see broken.
  if (payload.stack !== null) return null;
  if (!branchDeletion.offered) return null;
  return { kind: "checkbox", label: DELETE_BRANCH_CHECKBOX, checked: ui.deleteBranch };
};

/**
 * The request body for a merge — the ONE place it is built, so "what is sent" is
 * provably "what was displayed" (§1.2's WYSIWYG rule).
 *
 * `expectedHeadOid` is the PAYLOAD's head, never the session's or the poller's:
 * that is the head the commit count, the default message and the status strip all
 * describe, so it is the only oid the user can be said to have seen (§3.3).
 *
 * The two message fields are sent for `MERGE`/`SQUASH` even when untouched.
 * Omitting them would let GitHub recompute its default at merge time, which
 * differs from the shown text if the PR title changed in between — and a commit
 * message the user did not see is exactly the surprise this box exists to avoid.
 */
export const mergeRequestFor = (
  payload: MergeBoxPayload,
  ui: MergeBoxUi,
  clientToken: string,
): MergeRequestBody => {
  if (selectedActionFor(payload, ui) === "enqueue") {
    // The queue picks the method and writes the messages, and a queued merge
    // never deletes the head branch (§3.2).
    return {
      action: "enqueue",
      pin: confirmedPin(payload, ui, "enqueue"),
      clientToken,
      expectedHeadOid: payload.headRefOid,
      deleteBranch: false,
    };
  }
  const method = selectedMethod(payload, ui);
  // Stacked PRs too: the text becomes this PR's commit (async-merge §4.2).
  const editor = editorValues(payload, ui, method);
  const bypass = bypassConsentValid(payload, ui);
  const action = bypass ? "bypass_merge" : "merge";
  return {
    action,
    pin: confirmedPin(payload, ui, action),
    clientToken,
    method,
    expectedHeadOid: payload.headRefOid,
    // §5.4: never offered for a stack merge (checked explicitly, same reasoning
    // as `branchAffordance`'s own stack guard — the view-model states the rule
    // rather than leaning on the server always sending `offered: false` here).
    deleteBranch: payload.stack === null && ui.deleteBranch && payload.branchDeletion.offered,
    ...(editor !== null && { commitHeadline: editor.headline, commitBody: editor.body }),
    ...(bypass && { bypass: true as const }),
  };
};

/**
 * The pin Confirm sends: the one step 1 captured for this action (§4.1), so
 * the server's recheck compares against what the user was shown; the current
 * offer's pin only when nothing was captured.
 */
const confirmedPin = (payload: MergeBoxPayload, ui: MergeBoxUi, action: MergeStartAction): string =>
  ui.snapshot !== null && ui.snapshot.action === action
    ? ui.snapshot.pin
    : (offerFor(payload, action)?.pin ?? "");

/**
 * The request body for enabling auto-merge.
 */
export const autoMergeRequestFor = (
  payload: MergeBoxPayload,
  ui: MergeBoxUi,
): EnableAutoMergeRequestBody => {
  if (selectedActionFor(payload, ui) === "merge_when_ready") {
    // No method and no text: the queue decides both (§3.2).
    return {
      action: "merge_when_ready",
      pin: confirmedPin(payload, ui, "merge_when_ready"),
      expectedHeadOid: payload.headRefOid,
    };
  }
  const method = selectedMethod(payload, ui);
  const editor = editorValues(payload, ui, method);
  return {
    action: "enable_auto_merge",
    pin: confirmedPin(payload, ui, "enable_auto_merge"),
    method,
    expectedHeadOid: payload.headRefOid,
    ...(editor !== null && { commitHeadline: editor.headline, commitBody: editor.body }),
  };
};

/** The box's UI state at first mount — nothing chosen, nothing expanded, opt-in unchecked. */
export const initialMergeBoxUi = (): Omit<
  MergeBoxUi,
  "busy" | "online" | "headMoved" | "refetching"
> => ({
  method: null,
  expanded: false,
  edits: {},
  deleteBranch: false,
  armed: false,
  openedForHeadOid: null,
  snapshot: null,
  bypassConsentPin: null,
  targetChanged: false,
});
