// The merge box's pure view-model: `MergeBoxPayload` + the box's own UI state →
// exactly what `MergeBox.tsx` renders. Every render and every component test goes
// through this, so "what the box shows" is testable without a DOM and cannot
// diverge between the two.
//
// It decides NOTHING about whether a merge may happen. `payload.canMerge` is the
// server's verdict, re-evaluated server-side against a fresh read before any
// mutation (§3.7); this only folds in the reasons the CLIENT knows about — being
// offline, a request already in flight, the head having moved under the open
// editor — and turns the whole thing into a disabled state with a stated reason.
//
// See §1/§3 of `docs/superpowers/specs/2026-09-02-merge-design.md`.

import type {
  EnableAutoMergeRequestBody,
  MergeBoxPayload,
  MergeCommitDefaults,
  MergeMethod,
  PrGithubState,
} from "@purr/api-types";

import {
  CONFIRM_AUTO_MERGE_BUTTON,
  DELETE_BRANCH_CHECKBOX,
  EMPTY_HEADLINE,
  ENABLE_AUTO_MERGE_BUTTON,
  HEAD_MOVED_NOTICE,
  MERGE_DISABLED_HERE,
  MERGE_METHOD_COPY,
  NO_WRITE_ACCESS,
  OFFLINE_MERGE_DISABLED,
  STACK_EDITOR_NOTE,
  autoDeleteNotice,
  autoMergeNotice,
  deletedBranchNotice,
  mergeQueueNotice,
  mergeStripCopy,
  mergeTargetLine,
  queuedPositionNotice,
  stackMergeButtonLabel,
  stackMergeList,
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
  /** Step 1's button label. */
  buttonLabel: string;
  /** Step 2's button label, and its accessible name (which names the PR — §3.6). */
  confirmLabel: string;
  confirmAccessibleName: string;
  /** `<head> → <base> in owner/repo`, under Confirm. */
  targetLine: string;
  /** Absent for `REBASE`, while collapsed, and for any stacked PR (`editorNote`
   * takes its place — §5.4). */
  editor: MergeEditorView | null;
  /** Whether the primary action is enabling auto-merge. */
  isAutoMerge: boolean;
  /** Whether auto-merge can be disabled right now. */
  canDisableAutoMerge: boolean;
  /** The line replacing the editor for a stacked PR, while expanded: GitHub
   * writes the commit messages for a stack merge, so there is nothing to edit
   * (§5.4). Null unless `payload.stack !== null` and the box is expanded. */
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
  /** §3.4's "new commits since this box was opened" warning. */
  staleNotice: string | null;
}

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
  isAutoMerge = false,
): string | null => {
  if (payload.mergeDisabled) return MERGE_DISABLED_HERE;
  if (!payload.writeAccess) return NO_WRITE_ACCESS;
  if (!ui.online) return OFFLINE_MERGE_DISABLED;
  if (ui.headMoved) return HEAD_MOVED_NOTICE;
  if (!payload.canMerge && !isAutoMerge) {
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
  mergeStripCopy(payload.gate, {
    baseRefName: payload.baseRefName,
    headRefName: payload.headRefName,
    counts: payload.checkCounts,
    blocked: payload.blocked,
    stack: payload.stack,
  });

/**
 * Lays a FRESHER lifecycle observation over the payload — the poller's
 * `checks.prState`, which is what the header's own status chip reads.
 *
 * Needed because the two move at different speeds. The moment a merge lands, the
 * response's `adoptChecks` write says `MERGED`, but the box's own payload is still
 * the pre-merge read it was computed from: without this, the box went on offering
 * **Squash and merge** on a PR the header already showed as merged (caught in the
 * browser pass, not by a test — every unit test seeded both consistently).
 *
 * This is the SAME rule `deriveMergeBox` applies server-side (§1.3: the PR's
 * lifecycle wins over its branch state, because a merged PR's `mergeStateStatus`
 * is meaningless — cli/cli#1 still reports `DIRTY`), just applied again to
 * whichever observation is newer. `canMerge` is forced false alongside it: purr
 * must never offer to merge something it has just been told is merged, and the
 * server would refuse anyway.
 */
const withObservedLifecycle = (
  payload: MergeBoxPayload,
  observed: PrGithubState | undefined,
): MergeBoxPayload => {
  if (observed === undefined || observed === payload.prState || observed === "OPEN") return payload;
  return {
    ...payload,
    prState: observed,
    gate: observed === "MERGED" ? "merged" : "closed",
    canMerge: false,
  };
};

/**
 * The whole view. `prNumber`/`owner`/`repo`/`commitCount` come from the session
 * rather than the payload: the box says which PR it is about (§3.6) and spells out
 * the commit count in GitHub's explainer (§1.1), neither of which is a fact about
 * mergeability worth a second wire field.
 */
export const mergeBoxView = (
  rawPayload: MergeBoxPayload,
  ui: MergeBoxUi,
  pr: {
    owner: string;
    repo: string;
    number: number;
    commitCount: number;
    /**
     * The poller's own `checks.prState`, when it has one — the same observation the
     * header's status chip prefers. Overrides the payload's when it is fresher; see
     * `withObservedLifecycle`.
     */
    observedPrState?: PrGithubState;
  },
): MergeBoxView => {
  const payload = withObservedLifecycle(rawPayload, pr.observedPrState);
  const strip = stripFor(payload);
  const selected = selectedMethod(payload, ui);
  const copy = MERGE_METHOD_COPY[selected];
  const isAutoMerge =
    !payload.canMerge && payload.viewerCanEnableAutoMerge && payload.autoMerge === null;
  const canDisableAutoMerge =
    payload.viewerCanDisableAutoMerge && !payload.mergeDisabled && ui.online && !ui.busy;
  const disabledReason = startDisabledReason(payload, ui, isAutoMerge);
  // GitHub's async merge endpoint (§5.4) merges this PR AND every unmerged layer
  // below it together — `k === 1` (the bottom layer alone, or a non-stacked PR)
  // confirms exactly like today; only `k > 1` gets the stack-flavoured copy.
  const stack = payload.stack;
  const headUnderEditorMoved = headMovedUnderEditor(payload, ui);
  // Only meaningful once the editor is open — a collapsed box has no subject to be
  // empty, and reporting one would disable step 1 for no reason the user can see.
  const headlineEmpty = ui.expanded && commitHeadlineEmpty(payload, ui);
  const merged = payload.prState === "MERGED";
  const queued = payload.queue !== null;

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
    explainer: copy.explainer(pr.commitCount),
    isAutoMerge,
    canDisableAutoMerge,
    buttonLabel: isAutoMerge
      ? ENABLE_AUTO_MERGE_BUTTON
      : stack !== null && stack.merging.length > 1
        ? stackMergeButtonLabel(stack.merging.length, stack.baseRefName)
        : copy.button,
    confirmLabel: isAutoMerge ? CONFIRM_AUTO_MERGE_BUTTON : copy.confirm,
    // The accessible name names the METHOD and the PR: a screen-reader user
    // confirming an irreversible action on one of several open tabs has to hear
    // which one, and the visible label alone does not say (§3.6, a11y).
    confirmAccessibleName: isAutoMerge
      ? `${CONFIRM_AUTO_MERGE_BUTTON} (${copy.title.toLowerCase()}) — #${pr.number} into ${payload.baseRefName}`
      : `${copy.confirm} — #${pr.number} into ${payload.baseRefName}`,
    targetLine: mergeTargetLine({
      headRefName: payload.headRefName,
      baseRefName: payload.baseRefName,
      owner: pr.owner,
      repo: pr.repo,
    }),
    // A stacked PR never gets the editor — `editorNote` explains why instead
    // (§5.4). Checked on `payload.stack`, not `stackedMerge`: the bottom layer of
    // a stack (`merging.length === 1`) still merges through the async endpoint and
    // still gets no editor, even though its button/confirm copy is unchanged.
    editor: ui.expanded && payload.stack === null ? editorValues(payload, ui, selected) : null,
    editorNote: ui.expanded && payload.stack !== null ? STACK_EDITOR_NOTE : null,
    stackMergeNumbers:
      stack !== null && stack.merging.length > 1 ? stackMergeList(stack.merging) : null,
    // Deliberately NOT gated on `headMovedUnderEditor`: pressing step 1 again is
    // precisely how the user accepts a new head, so blocking it would leave them
    // with a permanently dead box and no way out (§3.4 says "collapses to step 1",
    // which only means anything if step 1 still works).
    canStart:
      kind === "merge" && disabledReason === null && !ui.busy && (payload.canMerge || isAutoMerge),
    // Every condition for step 1, PLUS the four that only apply to step 2: the
    // editor must be open, the 300ms arming window must have passed (§3.1), the box
    // must not be mid-refetch (§4.3 — re-arm on SETTLE, not on the invalidate), and
    // the head must still be the one this editor was opened for (§3.4). `busy` is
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
      (payload.canMerge || isAutoMerge),
    disabledReason: headUnderEditorMoved
      ? HEAD_MOVED_NOTICE
      : headlineEmpty
        ? EMPTY_HEADLINE
        : disabledReason,
    branch: isAutoMerge
      ? payload.branchDeletion.automatic
        ? { kind: "note", text: autoDeleteNotice(payload.headRefName) }
        : null
      : branchAffordance(payload, ui),
    queueNotice: queued
      ? [
          mergeQueueNotice(payload.baseRefName),
          payload.queue?.position === null || payload.queue?.position === undefined
            ? null
            : queuedPositionNotice(payload.queue.position),
        ]
          .filter((line) => line !== null)
          .join(" · ")
      : null,
    autoMergeNotice:
      payload.autoMerge === null
        ? null
        : autoMergeNotice(payload.autoMerge.login, payload.autoMerge.mergeMethod),
    // Only worth saying while the box is OPEN on a still-open PR: after a merge
    // the head moving is not the user's problem any more.
    // Survives the collapse `headMovedUnderEditor` triggers, so the user can see
    // WHY the editor shut rather than watching it vanish for no stated reason.
    staleNotice: (ui.headMoved || headUnderEditorMoved) && !merged ? HEAD_MOVED_NOTICE : null,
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
): {
  method: MergeMethod;
  expectedHeadOid: string;
  commitHeadline?: string;
  commitBody?: string;
  deleteBranch: boolean;
} => {
  const method = selectedMethod(payload, ui);
  // §5.4: a stacked PR gets no editor at all — GitHub writes the commit messages
  // for a stack merge, so there is nothing here for the user to have seen, and
  // `commitHeadline`/`commitBody` must not ride along regardless of method.
  const editor = payload.stack === null ? editorValues(payload, ui, method) : null;
  return {
    method,
    expectedHeadOid: payload.headRefOid,
    // §5.4: never offered for a stack merge (checked explicitly, same reasoning
    // as `branchAffordance`'s own stack guard — the view-model states the rule
    // rather than leaning on the server always sending `offered: false` here).
    deleteBranch: payload.stack === null && ui.deleteBranch && payload.branchDeletion.offered,
    ...(editor !== null && { commitHeadline: editor.headline, commitBody: editor.body }),
  };
};

/**
 * The request body for enabling auto-merge.
 */
export const autoMergeRequestFor = (
  payload: MergeBoxPayload,
  ui: MergeBoxUi,
): EnableAutoMergeRequestBody => {
  const method = selectedMethod(payload, ui);
  const editor = editorValues(payload, ui, method);
  return {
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
});
