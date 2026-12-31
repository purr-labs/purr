import type { SearchQuerySpec } from "@purr/search-query";
import { diffPrefix, identityPrefix } from "./queries/keys.ts";
// The imperative flows of the app: every server mutation, plus the selection
// logic that ties them together. Ported behavior-for-behavior from the
// pre-React app; server data lives in the react-query cache and UI state in
// the zustand store, so these are plain functions rather than hooks.

import type {
  DeclaredOperationAnswer,
  ProviderCapability,
  AttachmentPayload,
  CheckAnnotationPayload,
  CommentMode,
  CommitDetailPayload,
  CommitRefPayload,
  DiffFile,
  FileView,
  FileViewUpdate,
  DeleteBranchResultPayload,
  DequeueResultPayload,
  DisableAutoMergeResultPayload,
  EnableAutoMergeRequestBody,
  EnableAutoMergeResultPayload,
  NotePayload,
  NotesPayload,
  MergeOperationView,
  MergeBoxPayload,
  MergeRequestBody,
  MergeResultPayload,
  MoveLocation,
  OpenPrResult,
  PrChecksPayload,
  PrIdentity,
  PrLocated,
  RangeViewPayload,
  ReactionContent,
  ReviewPayload,
  ReviewThreadPayload,
  ReviewedBulkResult,
  ReviewedResult,
  ReviewSummary,
  SameEditPlace,
  SearchResult,
  SessionPayload,
  Side,
  SubmitEvent,
  SubmitResult,
  WriteReceipt,
  SyncStatusPayload,
  UndoLocation,
  WalkStop,
  UndoResult,
  UndoTop,
  UpdateBranchMethod,
  UpdateBranchResultPayload,
  RebaseStackResultPayload,
  DiffHunk,
  DiffLine,
  DiffResponse,
  MarkBatchResponse,
  MarkChange,
  MovedSinceReview,
  WhitespaceMode,
  DependencyChangeItem,
  DescriptionPatchBody,
  DescriptionPatchResult,
  DescriptionPayload,
  DefinitionCandidate,
  PrRefPayload,
  TypedUnder,
} from "@purr/api-types";
import { commentModes, stampSchema, prApiPath } from "@purr/api-types";

import { isCancelledError } from "@tanstack/react-query";
import {
  ApiError,
  api,
  apiContent,
  captureWriteBinding,
  isCloneBusyError,
  isOfflineError,
  post,
  send,
  type WriteBinding,
} from "./api.ts";
import { encodeBase64, withoutDeadUploads } from "./lib/attachments.ts";
import { modeOf } from "./lib/whitespaceMode.ts";
import { onNewCarryOver } from "./lib/carryOver.ts";
import { bumpUndoIntentToken, getUndoIntentToken } from "./lib/undoToken.ts";
import {
  clearPrUndos,
  clearServerUndosOnCarryOver,
  dropClientUndosByTarget,
  getOfferedServerUndo,
  isNewestUndo,
  offerClientUndoToast,
  offerServerUndoToast,
  popNextUndo,
  pushServerUndoWrite,
  removeServerUndoFromStack,
  resetUndoStack,
  restoreServerUndoEntry,
  settleServerUndoWrite,
  withdrawClientUndo,
  withdrawOfferedUndo,
} from "./lib/undoStack.ts";
import { nextContext } from "./lib/diff.ts";
import {
  compilePathFilter,
  matchesPathQuery,
  directoryOf,
  fileInScope,
  filesInScope,
  flatFileOrder,
  visibleFiles,
} from "./lib/files.ts";
import { filesUnderDir, underDir } from "./lib/folderView.ts";
import { inboxFilterInForce, inboxItems, matchesFilter, nextUnresolvedAfter } from "./lib/inbox.ts";
import {
  assigneeKey,
  prStageKey,
  autoMergeKey,
  dequeueKey,
  deleteBranchKey,
  commentKey,
  conversationCommentKey,
  createNoteKey,
  deleteCommentKey,
  discardKey,
  editCommentKey,
  fileCommentKey,
  noteKey,
  openPrKey,
  placementRetryKey,
  reactionKey,
  refreshKey,
  replyKey,
  resolveKey,
  reviewBodyKey,
  mergeKey,
  rebaseStackKey,
  reviewerAddKey,
  reviewerKey,
  runExclusive,
  runQueued,
  submitKey,
  updateBranchKey,
} from "./lib/inflight.ts";
import { mapLine } from "./lib/lineMap.ts";
import {
  MERGING_IN_BACKGROUND,
  autoMergeDisabledToast,
  removedFromQueueToast,
  autoMergeEnabledToast,
  mergeWhenReadyToast,
  mergeFailed,
  stackRebaseConflictMessage,
  stackRebaseSuccessToast,
  updateBranchConflictMessage,
  updateBranchPendingToast,
  updateBranchSuccessToast,
} from "./lib/mergeCopy.ts";
import { canCompareSinceOriginalCommit } from "./lib/threads.ts";
import {
  anchorSource,
  headPathOf,
  lastTouchingCommit,
  pathAtScope,
} from "./lib/threadPlacement.ts";
import { viewerHasReaction } from "./lib/reactions.ts";
import {
  extendScopeTo,
  fetchedScopeQuery,
  formatScope,
  isFetchedScope,
  parseScope,
  rangeViewOf,
  scopeRevs,
  sessionHasCommit,
  sinceScopeOf,
  viewResolutionOf,
  type SessionWithRanges,
} from "./lib/scope.ts";
import {
  prune,
  record,
  remember,
  resolvePanels,
  worthRemembering,
  type ScopePreference,
} from "./lib/scopeMemory.ts";
import { ancestorDirKeys, buildTree, visibleFilesInTree } from "./lib/tree.ts";
import {
  fetchBulkDiff,
  fetchCloneState,
  fetchLineMap,
  isArea,
  keyPr,
  diffQuery,
  diffSnippetQuery,
  mergeBoxKey,
  openRangeScopes,
  prefetchFullDiff,
  prKey as prQueryKey,
  cachedSession,
  rangeViewFailed,
  rangeViewQuery,
  prKey as queryPrKey,
  statusKey,
  invalidateMarks,
} from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { readActivityOf } from "./queries/activity.ts";
import { fetchLineBefore, type LineBeforeAsk } from "./queries/lineBefore.ts";
import { LINE_BEFORE_NONE_TEXT, retryText } from "./lib/lineHistory.ts";
import { sessionQuery } from "./queries/session.ts";
import {
  actingOf,
  beginWriteGesture,
  ensureActing,
  hasActingAnswer,
  runPrWrite,
  type GestureStart,
} from "./queries/acting.ts";
import { runDescriptionMutation, runSessionRefresh } from "./queries/sessionMutations.ts";
import { reviewQuery } from "./queries/review.ts";
import {
  projectReview,
  reviewOfWrite,
  runReviewMutation,
  type ReviewWriteAck,
  type ReviewWriteResult,
} from "./queries/reviewMutations.ts";
import type { ReviewEdit } from "./lib/reviewEdits.ts";
import { marksQuery } from "./queries/marks.ts";
import { mutateNotesQuery } from "./queries/notes.ts";
import { checksQuery } from "./queries/checks.ts";
import { adoptRefreshChecks, runChecksMutation } from "./queries/checksMutations.ts";
import { checkAnnotationsQuery } from "./queries/checkAnnotations.ts";
import {
  awaitsSinceBaseline,
  resolveCommentAnchor,
  rowsAtHead,
  BASELINE_PENDING_TOAST,
  commentAnchorQuery,
} from "./queries/commentAnchor.ts";
import { evaluateMutationSnapshot, getNormalizedPin, markElsewhere } from "./queries/snapshot.ts";
import {
  acknowledge,
  addPending,
  captureIdentities,
  marksScopeOf,
  nextPendingSeq,
  normalizeRows,
  pendingFor,
  removePending,
  resetPendingReview,
  subscribePending,
  type PendingReview,
} from "./lib/pendingReview.ts";
import { need, needAll } from "./lib/reviewDemand.ts";
import {
  busy,
  CHANGE_STALE_TEXT,
  enqueue,
  NotSentError,
  REOPENED_TEXT,
  sendReviewWrite,
  setWaitingForServer,
  withOperation,
  WriteNotSettledError,
  type LandedOutcome,
  type Operation,
} from "./lib/reviewQueue.ts";
import { epochOf, seeEpoch } from "./lib/reviewOwners.ts";
import {
  acknowledgeMergeOperation,
  rememberSubmitted,
  settleMergeOperation,
} from "./lib/mergeOperations.ts";
import { inSelection, selectionBounds } from "./lib/lineSelection.ts";
import {
  isStillShown,
  sameEditChanges,
  settledRevisionOf,
  type EditSource,
  type SameEditOffer,
} from "./lib/sameEdits.ts";
import { reviewModel, type ReviewModel } from "./lib/reviewModels.ts";
import {
  NO_COVERAGE,
  countsForReview,
  isReviewLine,
  reviewWrite,
  type Coverage,
  type WriteBounds,
} from "./lib/reviewProgress.ts";
import { clearFlashTimer, jump, type JumpDestination } from "./reviewNavigation.ts";
import { currentNav, navMutate, readerChose } from "./navTransaction.ts";
import { activePanelId, pinCurrentPlace } from "./navRegistry.ts";
import { artifactFind, artifactPlaceOf } from "./lib/artifactFind.ts";
import { conversationFind } from "./lib/conversationFind.ts";
import type { DiscussionRow } from "./lib/discussionSearch.ts";
import { FULL_CONTEXT } from "./lib/diff.ts";
import { claimDraftFocus } from "./lib/draftFocus.ts";
import { rowsRead } from "./lib/rowRevs.ts";
import { overviewItem, overviewRows } from "./lib/overviewRows.ts";
import { isSameStop, stopFile, stopMarks, type ShownStop } from "./lib/walkPart.ts";
import { refOf, stopsOf } from "./lib/walkPath.ts";
import {
  closingOf,
  fileOfGroup,
  isAmong,
  isStillOpenIn,
  openChanges,
  readyDiff,
  type OpenNext,
  type SinceGroup,
} from "./lib/stillOpen.ts";
import {
  filesOfStop,
  isOnStop,
  isPageCovered,
  isShowingRowsOf,
  isStopStillShown,
  shownStop,
  NOT_IN_STOP,
  stopNow,
} from "./shownStop.ts";
import { bringOnPage, goToStop, goToUndone, isWalking, markStep } from "./walk.ts";
import {
  activatePanel,
  activePanelDir,
  activePanelPath,
  activePanelStopRef,
  isSameStopRef,
  leaveStops,
  panelAnchors,
  setSection,
  type PanelLayout,
  type StopRef,
  placeRowIn,
} from "./lib/panels.ts";
import {
  clearMountedDraftDom,
  fileDraftForScopePath,
  flushActiveDrafts,
  draftUpkeep,
  findEditableCommentTarget,
  parseDraftKey,
  pinnedDraftPathsInScope,
  postingEditDraftKey,
  resolveDraftScopePath,
  restoreMountedDraftDom,
  reviewBodyDraftKey,
  type DraftEntry,
  type DraftMeta,
  type DraftRevs,
  type LineDraftEntry,
  type PlacedLineDraft,
  type ResolvedDraft,
} from "./lib/drafts.ts";
import {
  closeNoteForm,
  adoptPanelLayout,
  beginLineSelection,
  clearArtifactsOpenKey,
  clearDrafts,
  clearLineSelection,
  closeSinceNotice,
  conversationDraftKey,
  dismissToastFor,
  dropSameEdits,
  noteSameEditsMarked,
  seekSameEdits,
  editDraftKey,
  effectiveContext,
  expandThread,
  fileDraftKey,
  focusConversationReply,
  focusOn,
  composerDraftKey,
  loadLargeDiff,
  markSeen,
  onTabClose,
  closeFileComposer,
  openFileComposer,
  openSinceNotice,
  askedNow,
  isStillAt,
  type AskedAt,
  openSplitPanel,
  openTab,
  openTabBackground,
  replyDraftKey,
  draftOf,
  saveDraft,
  saveDraftFor,
  sayTraceCommentKept,
  setActivePanelLocation,
  setActivePanelPath,
  setCommitActiveSurface,
  setPanelSection,
  setInboxCursor,
  setInboxFilter,
  setInboxReplyOpen,
  openArtifact,
  openReviewDrawer,
  setInspectorTab,
  setHideWhitespace,
  setView,
  setWrap,
  toast,
  toggleExpandedSymbol,
  toggleSymbolFold,
  type ToastAction,
  unfinishedNoteKey,
  useUi,
  type CommitTab,
  type UnfinishedPlace,
  type UiState,
} from "./store.ts";
import { correspond, findOutlineSymbol, hunkLabel } from "@purr/symbols";
import { COMMIT_MAIN_PANEL_ID, panelModelPath } from "./lib/reviewModels.ts";
import { commitSearchKey, dropSearches, retargetSearch } from "./lib/searchTabs.ts";
import { pickFocusedHunkSymbolId } from "./lib/symbolExpand.ts";
import { commitDetailQuery, repoCommitDetailQuery } from "./queries/commits.ts";
import { cachedActiveFileSymbols } from "./queries/symbols.ts";
import {
  GLOBAL_READ_SCOPE,
  hasDetails,
  hostReadScope,
  isPrRepo,
  prReadScope,
  sameReadScope,
  type PrTab,
  type ReadScope,
} from "./lib/prRef.ts";
import { commitTabScope } from "./lib/readScope.tsx";

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * Every action here mutates the PR that is active when the action STARTS;
 * none run without one. Async actions capture this ref at entry and key all
 * their cache writes by it — the user can switch tabs while a request is in
 * flight, and a continuation must never write the old PR's data under the
 * new PR's key.
 */
const activeTab = (): PrTab => {
  const pr = useUi.getState().pr;
  if (!pr) throw new Error("no PR open");
  return pr;
};

/**
 * The one check every PR write passes, on the PR it is handed or the active
 * one alike: a PR the server has described. A tab a link opened by its locator
 * alone is still opening, and nothing is written to a PR the reader has not yet
 * been shown. The write's parameters ask for a described PR, so a caller holding
 * a tab narrows it when the gesture begins; this check holds at run time too.
 */
const writablePr = (pr: PrTab | null | undefined): PrRefPayload | null =>
  pr !== null && pr !== undefined && hasDetails(pr) ? pr : null;

/** `writablePr`, for an action that throws at its call site when there is none. */
const writableTarget = (pr: PrTab | null | undefined): PrRefPayload => {
  const writable = writablePr(pr);
  if (writable !== null) return writable;
  throw new Error(pr === null || pr === undefined ? "no PR open" : "the PR is still opening");
};

/** The active PR, for a write: `writableTarget` of the tab on screen. */
const activePr = (): PrRefPayload => writableTarget(useUi.getState().pr);

/**
 * Every state-changing action below is single-flighted through the registry in
 * `lib/inflight.ts`: the exported entry point resolves its PR ref and key
 * SYNCHRONOUSLY (so `activePr()`'s "no PR open" still throws at the call site,
 * as it always has, and so the key is the one the UI's `useInflight` renders
 * against), then hands the real work to an unguarded internal. Guarding at
 * exactly one level per key is deliberate: a nested `runExclusive` with a key
 * its own caller already holds would await its own promise.
 *
 * "Every" is enforced, not asserted: `actionsRegistry.test.ts` calls each
 * exported mutation and fails if it registers no key. It says so because this
 * comment was once wrong — `requestReviewerAgain` landed with a private
 * `Set` of in-flight pairs instead, and a component `useState` mirroring it, so
 * unmounting its chip mid-request left an enabled-looking button that did
 * nothing when clicked. One key, read by both layers, cannot drift like that.
 * The single exception is `uploadAttachment`, which is per-file by nature; see
 * that test's exemption note.
 *
 * A response is a WHOLE review payload, so two DIFFERENT keys writing the same
 * cache entry still need ordering — that is `adoptReview`'s job, above.
 */

/**
 * Whether `ref` is still the active tab. Post-await writes to the flattened
 * per-PR UI state (path, composer, drawer…) belong to whichever tab is active
 * NOW, so continuations must check this before touching it.
 */
const isActive = (ref: PrLocated): boolean => {
  const pr = useUi.getState().pr;
  return pr !== null && pr.locator === ref.locator;
};

const prUrl = (ref: PrLocated, tail: string): string => `${prApiPath(ref)}${tail}`;

/** The human-readable text of a failed request, for error toasts. */
const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What every offline-blocked mutation toasts — one consistent text. Exported for tests. */
export const OFFLINE_TOAST = "You're offline — GitHub is unreachable";

/** What offline-outboxed comments toast on acceptance. Exported for tests. */
export const SAVED_OFFLINE_TOAST = "Saved locally — will sync when back online";

/**
 * The shared mutation-failure toast: the server's offline 503 reads as one
 * consistent "you're offline" line (comment-ish mutations never hit this —
 * they're outboxed server-side); anything else keeps the labelled error.
 */
/** What `failureToast` says for `error` — also shown inline by a composer that keeps its draft. */
export const failureText = (prefix: string, error: unknown): string =>
  isOfflineError(error)
    ? OFFLINE_TOAST
    : error instanceof WriteNotSettledError
      ? error.message
      : `${prefix}: ${message(error)}`;

export const failureToast = (prefix: string, error: unknown, action?: ToastAction): void => {
  toast(failureText(prefix, error), action);
};

/** The server refused an edit or delete of a queued comment while it is being posted. */
const OUTBOX_SENDING_TOAST = "Being posted — try again in a moment";

const isOutboxSending = (error: unknown): boolean =>
  error instanceof ApiError && error.code === "outbox-sending";

/**
 * An edit of comment `id` the server answered: saved, its edit draft (while it still holds `body`)
 * and its refused-while-posting draft are done; refused because the comment is being posted, the
 * text moves from the comment's editor (which the posted comment's refresh will unmount) to a
 * `posting-edit` draft in the unsent-drafts list. Answers whether the refusal was that one.
 */
/**
 * A comment edit refused because the comment changed since it was loaded (`comment-changed`,
 * sent only for an edit with a `base`: a task tick): toasts and rereads the review so the
 * latest body shows. Answers whether `error` was that refusal.
 */
const settleStaleComment = (pr: PrLocated, error: unknown): boolean => {
  if (!(error instanceof ApiError) || error.code !== "comment-changed") return false;
  toast("This comment changed since it was loaded — showing the latest");
  void queryClient.invalidateQueries({ queryKey: reviewQuery(pr).queryKey });
  return true;
};

const settleCommentEdit = (pr: PrLocated, id: string, body: string, error?: unknown): boolean => {
  if (error === undefined) {
    clearSentDraft(pr, editDraftKey(id), body);
    saveDraftFor(pr, postingEditDraftKey(id), "");
    return false;
  }
  if (!isOutboxSending(error)) return false;
  saveDraftFor(pr, postingEditDraftKey(id), body);
  clearEditDraft(pr, id);
  toast(OUTBOX_SENDING_TOAST);
  return true;
};

/**
 * Uploads one pasted/dropped attachment, returning its hosted URL. A PR write
 * (spec §8.3): posted to `…/attachments` of `pr` (the open PR by default),
 * whose repo GitHub requires for a user-attachment upload, as that PR's tab
 * identity at its revision. Sent under the binding the tab acts as when the
 * file was pasted or dropped (`gesture`, its paste's, else begun now): the write is registered at
 * once (so no switch starts while the file waits in `schedule` or is read), and
 * when the tab was rebound meanwhile anyway (a re-route) the server refuses it
 * rather than upload it as the new identity. `schedule` runs the reading
 * and the post (the caller's upload queue). Throws — the caller
 * (useAttachmentPaste) owns the placeholder cleanup and the toast, since it
 * must undo its own text edit.
 */
export const uploadAttachment = (
  file: File,
  pr?: PrRefPayload | null,
  schedule: <T>(task: () => Promise<T>) => Promise<T> = (task) => task(),
  pasted?: GestureStart,
): Promise<string> => {
  let target: PrRefPayload;
  try {
    target = writableTarget(pr ?? useUi.getState().pr);
  } catch (error) {
    return Promise.reject(error);
  }
  const gesture = pasted ?? beginWriteGesture(target);
  return runPrWrite(target, () =>
    schedule(async () => {
      const data = encodeBase64(await file.arrayBuffer());
      return post<AttachmentPayload>(
        `${prApiPath(target)}/attachments`,
        { name: file.name, contentType: file.type, data },
        await gesture,
      );
    }),
  ).then((payload) => payload.url);
};

/**
 * Reads the pull request description body from GitHub and updates the session cache.
 */
export const getPrDescription = async (): Promise<string> => {
  const pr = activePr();
  const result = await runDescriptionMutation(queryClient, pr, undefined, () =>
    api<DescriptionPayload>(prUrl(pr, "/review/description")),
  );
  return result.body;
};

export type UpdatePrDescriptionResult = { ok: true } | { ok: false; conflict?: string };

/**
 * Updates the pull request description body.
 */
export const updatePrDescription = async (
  body: string,
  base?: string,
  options: { quiet?: boolean } = {},
): Promise<UpdatePrDescriptionResult> => {
  const pr = activePr();
  try {
    const payload: DescriptionPatchBody = { body, ...(base !== undefined ? { base } : {}) };
    // One gesture: sent, and settled, as the binding it started under, whatever the PR is bound
    // to once it answers.
    const binding = await beginWriteGesture(pr);
    const result = await runDescriptionMutation(
      queryClient,
      pr,
      body,
      async () => {
        try {
          return await settledReviewWrite(
            pr,
            (operation) =>
              send<DescriptionPatchResult>(
                "PATCH",
                withOperation(prUrl(pr, "/review/description"), operation),
                payload,
                operation.binding,
              ),
            // Committed with its answer lost: what it wrote is what GitHub now has.
            () => ({ ok: true, body }),
            binding,
          );
        } catch (error) {
          if (error instanceof ApiError && error.code === "description-changed") {
            const current = typeof error.payload?.current === "string" ? error.payload.current : "";
            const parsed = stampSchema.safeParse(error.payload?.stamp);
            return {
              ok: false,
              body: current,
              ...(parsed.success ? { stamp: parsed.data } : {}),
            };
          }
          throw error;
        }
      },
      binding,
    );
    if (!result.ok) return { ok: false, conflict: result.body };
    // A task tick is quiet: the ticked box is its own confirmation.
    if (options.quiet !== true) toast("PR description updated");
    return { ok: true };
  } catch (error) {
    failureToast("Couldn't update PR description", error);
    return { ok: false };
  }
};

/** The session as readers see it: the stored payload plus its cached views (never stored together). */
const getSessionFor = (ref: PrLocated): SessionWithRanges | undefined =>
  cachedSession(queryClient, ref);

const getSession = (): SessionWithRanges | undefined => {
  const pr = useUi.getState().pr;
  return pr ? getSessionFor(pr) : undefined;
};

/** The open PR's composed session (payload plus loaded views), as read now. */
export const getSessionNow = getSession;

/**
 * Whether the open PR's provider offers `capability`, from its session as cached now: what a
 * command or shortcut outside React asks (components use `useCapability`).
 */
export const sessionOffers = (capability: ProviderCapability): boolean =>
  getSession()?.capabilities[capability] === true;

/** A comment-ish write that may have been posted, and nothing can tell: the user decides. */
const MAY_NOT_BE_POSTED_TEXT =
  "May not have been posted. Your text is kept: check the review, then post it again or discard it.";
/** A review-state write (a mark, a check, an Undo) that may have been saved, and nothing can tell. */
const MAY_NOT_BE_SAVED_TEXT = "May not have been saved. Check the review, then send it again.";

/** A write's outcome its lookup (or a duplicate's answer) proved committed. */
type CommittedOutcome = Extract<LandedOutcome<unknown>, { kind: "committed" }>;

/**
 * A review write its lookup confirmed committed, its own answer lost: acknowledged at the review
 * read stamp its answer carried (the review's process domain, never the ownership's epoch), and
 * queued when it went to the outbox. Its edit shows until a review read includes it; with no
 * stamp known, nothing projects it and the review read again shows it.
 */
const acknowledgedReview = ({ receipt }: CommittedOutcome): ReviewWriteAck => ({
  reviewless: true,
  receipt,
});

/**
 * Opens `pr`'s session for a write, which acquires the PR, and sees the epoch it names: from
 * the cache when it has one, or read again (`again`) when the PR's owner was not this process.
 */
const openForWrite = async (pr: PrLocated, again: boolean): Promise<void> => {
  if (again) {
    await queryClient.invalidateQueries({
      queryKey: sessionQuery(pr).queryKey,
      exact: true,
      refetchType: "none",
    });
  }
  const session = again
    ? await queryClient.fetchQuery(sessionQuery(pr))
    : await queryClient.ensureQueryData(sessionQuery(pr));
  seeEpoch(pr, session.stamp.epoch, session.stamp.revision);
};

/**
 * Sends a review write under its operation id (`sendReviewWrite`) and answers what it settled
 * as: its answer, or, committed with its answer lost, `committed(outcome)` (never sent
 * again): a write its outcome confirmed committed succeeds, with nothing read for it. A refusal
 * throws the server's own error; a write that may have run, or that another owner took over,
 * throws `WriteNotSettledError` (`unknownText` when nothing can tell whether it ran) and is
 * offered again by its caller, which keeps the draft.
 */
const settledReviewWrite = async <R, C>(
  pr: PrLocated,
  request: (operation: Operation) => Promise<R>,
  committed: (outcome: CommittedOutcome) => C,
  binding: WriteBinding,
  unknownText: string = MAY_NOT_BE_POSTED_TEXT,
): Promise<R | C> => {
  const outcome = await sendReviewWrite(pr, request, (again) => openForWrite(pr, again), binding);
  if (outcome.kind === "answered") return outcome.answer;
  if (outcome.kind === "committed") return committed(outcome);
  if (outcome.kind === "refused") {
    if (outcome.error !== undefined) throw outcome.error;
    throw new WriteNotSettledError(outcome.reason);
  }
  if (outcome.kind === "owner") {
    if (outcome.epoch !== null) seeEpoch(pr, outcome.epoch);
    needAll(pr, "fresh");
    throw new WriteNotSettledError(REOPENED_TEXT);
  }
  throw new WriteNotSettledError(unknownText);
};

/**
 * Runs a review write (`fn`, sent as `operation`) and projects its pending edit over server
 * data. Its outcome is settled by `settledReviewWrite`, under `binding`, its gesture's (a
 * gesture of its own by default).
 */
const mutateReview = (
  pr: PrLocated,
  fn: (operation: Operation) => Promise<ReviewPayload>,
  edit?: ReviewEdit,
  scopeId?: string,
  temporary?: ReviewEdit,
  binding?: GestureStart,
): Promise<ReviewWriteResult> =>
  projectReviewWrite(
    pr,
    (sentAs) => settledReviewWrite(pr, fn, acknowledgedReview, sentAs),
    edit,
    scopeId,
    temporary,
    binding,
  );

/**
 * Runs `fn`, a review write settled under the binding it is given (`binding`, its gesture's, or
 * one begun now), and projects its pending edit over server data.
 */
const projectReviewWrite = async (
  pr: PrLocated,
  fn: (binding: WriteBinding) => Promise<ReviewWriteResult>,
  edit?: ReviewEdit,
  scopeId?: string,
  temporary?: ReviewEdit,
  gesture?: GestureStart,
): Promise<ReviewWriteResult> => {
  const client = queryClient;
  const started = gesture ?? beginWriteGesture(pr);
  // Awaited only when it waits: a write on an open tab projects its edit at once.
  const binding = started instanceof Promise ? await started : started;
  const before = client.getQueryData(reviewQuery(pr).queryKey);
  const review = await runReviewMutation(
    client,
    pr,
    edit,
    fn,
    temporary || scopeId?.startsWith("comment:") ? "outbox-capable" : scopeId,
    temporary,
    binding,
  );
  const answered = reviewOfWrite(review);
  if (before && answered) expandCreatedThreads(pr, before, answered);
  return review;
};

/**
 * Expands the threads a mutation's response has and the cache did not: the
 * ones the viewer just created, which must never be born collapsed under
 * "Collapse comments". Other people's new threads arrive by refetch, not here.
 * Collapse state is the ACTIVE tab's, so only its own posts count.
 */
const expandCreatedThreads = (
  ref: PrLocated,
  before: ReviewPayload | undefined,
  after: ReviewPayload,
): void => {
  if (!before || !isActive(ref)) return;
  const known = new Set(before.threads.map((thread) => thread.id));
  for (const thread of after.threads) if (!known.has(thread.id)) expandThread(thread.id);
};

/**
 * Test-only: drops every module-level latch in this file, for the same reason
 * `resetInflight` exists — one test's leftovers must not decide another test's
 * behavior.
 */
export const resetActionLatches = (): void => {
  resetPendingReview();
  resetUndoStack();
  staleToastedEpoch.clear();
  pendingResolve = null;
  blameClosedAt = 0;
  clearFlashTimer();
};

const getReviewFor = (ref: PrLocated): ReviewPayload | undefined => {
  const client = queryClient;
  const review = client.getQueryData(reviewQuery(ref).queryKey);
  return review && projectReview(client, ref, review);
};

/**
 * Every scope this session can still show: the head scope, the since scope it
 * offers (if any), each of its commits, and each loaded range view. A refresh
 * (or a force-push) can drop commits and always drops the cached ranges, so
 * scope memory for anything not in here can never be restored — see `prune`.
 */
const knownScopes = (session: SessionWithRanges): ReadonlySet<string> => {
  const since = sinceScopeOf(session);
  return new Set([
    "head",
    ...(since === null ? [] : [since]),
    ...session.commits.map((commit) => commit.oid),
    ...Object.keys(session.ranges ?? {}),
  ]);
};

/**
 * Drops scope memory this session cannot reach: entries for scopes it has no
 * commit (or loaded range) for, and panel ids the layout no longer has.
 *
 * Called on a refresh — a rebuild can throw commits away, and always drops the
 * cached range views — and once at boot, because a RESTORED map was recorded
 * against a session that may since have been force-pushed, and the boot restore
 * itself can only prune by panel id (no session has loaded yet).
 */
export const pruneScopeMemory = (session: SessionWithRanges): void => {
  useUi.setState((state) => {
    const locations = prune(
      state.locations,
      knownScopes(session),
      new Set(state.panels.panels.map((panel) => panel.id)),
    );
    return locations === state.locations ? state : { locations };
  });
};

/**
 * Leaves a commit scope `session` no longer has — a force-push dropped the
 * commit — for All changes, keeping the file the reader is on when All
 * changes has it, and says so. True when it left. A range or since scope is
 * `ensureRangeView`'s to leave: its view fails to load.
 */
export const leaveDroppedCommitScope = (session: SessionPayload): boolean => {
  const { scope } = useUi.getState();
  if (scope === "head" || isFetchedScope(scope)) return false;
  if (sessionHasCommit(session, scope)) return false;
  toast(`Commit ${scope.slice(0, 7)} is no longer in this PR — showing All changes`);
  switchScope("head");
  return true;
};

const scopeFiles = (): FileView[] => {
  const session = getSession();
  return session ? filesInScope(session, useUi.getState().scope) : [];
};

const currentPinnedDraftPaths = (): ReadonlySet<string> | undefined => {
  const state = useUi.getState();
  const session = getSession();
  const review = state.pr ? getReviewFor(state.pr) : undefined;
  return pinnedDraftPathsInScope(state.drafts, state.draftMeta, review, session, state.scope);
};

const currentVisible = (): FileView[] => {
  const { filter, hideReviewed, fileSort, fileSortDirection } = useUi.getState();
  return visibleFiles(
    scopeFiles(),
    filter,
    hideReviewed,
    fileSort,
    fileSortDirection,
    currentPinnedDraftPaths(),
  );
};

/** The files of the stop the active panel shows, in its order; null when it is on no stop. */
const shownStopFiles = (at = shownStop()): FileView[] | null =>
  isOnStop() ? filesOfStop(at) : null;

const orderedVisible = (): FileView[] => {
  const ofStop = shownStopFiles();
  if (ofStop !== null) return ofStop;
  const state = useUi.getState();
  const { treeView, collapsedDirs, fileSort, fileSortDirection, groupByDirectory } = state;
  const compiled = compilePathFilter(state.filter);
  const files = visibleFiles(
    scopeFiles(),
    compiled,
    state.hideReviewed,
    fileSort,
    fileSortDirection,
    currentPinnedDraftPaths(),
  );
  if (!treeView) return flatFileOrder(files, groupByDirectory);
  return visibleFilesInTree(
    buildTree(files, fileSort, fileSortDirection),
    collapsedDirs,
    compiled.active,
  );
};

/**
 * Review navigation's file order (spec §2.3): the sidebar's sort, grouping and
 * filter, the same list j/k walk, but every file in it, so collapsed tree
 * directories and hidden reviewed files are included (reviewed files have
 * nothing to land on anyway, unless a queued write unmarks one), limited to
 * the open folder's root, or the files of the open stop `at`.
 */
export const navOrderFiles = (at = shownStop()): FileView[] => {
  const ofStop = shownStopFiles(at);
  if (ofStop !== null) return ofStop;
  const state = useUi.getState();
  const { treeView, fileSort, fileSortDirection, groupByDirectory, dir } = state;
  const compiled = compilePathFilter(state.filter);
  const files = visibleFiles(scopeFiles(), compiled, false, fileSort, fileSortDirection);
  const ordered = treeView
    ? visibleFilesInTree(buildTree(files, fileSort, fileSortDirection), new Set(), compiled.active)
    : flatFileOrder(files, groupByDirectory);
  return dir === null ? ordered : filesUnderDir(ordered, dir);
};

/**
 * Expands whichever ancestor directories are collapsed so `path` is visible in tree mode.
 * Every place that sets `path` — click, j/k landing, deep-link boot, auto-advance, scope
 * changes, refresh — must call this too, or a collapsed dir can end up holding the
 * selection with nothing rendered for it. Cheap, and a no-op in flat mode or when nothing
 * needs opening.
 */
export const expandAncestors = (path: string): void => {
  const { fileSort, fileSortDirection } = useUi.getState();
  const keys = ancestorDirKeys(buildTree(currentVisible(), fileSort, fileSortDirection), path);
  if (!keys || keys.length === 0) return;
  useUi.setState((state) => {
    if (!keys.some((key) => state.collapsedDirs.has(key))) return state;
    const next = new Set(state.collapsedDirs);
    keys.forEach((key) => next.delete(key));
    return { collapsedDirs: next };
  });
};

const fileEntry = (path: string | null, scope?: string): FileView | null => {
  if (!path) return null;
  if (scope !== undefined) {
    const session = getSession();
    return (session ? fileInScope(session, scope, path) : null) ?? fileEntry(path);
  }
  return scopeFiles().find((file) => file.path === path) ?? null;
};

/**
 * The scope a reviewed-state write is made in: the active canonical scope
 * string, verbatim — the same string the marks writes send — so a check in
 * a range or since view covers exactly the lines that view shows.
 */
const currentCommit = (): string => useUi.getState().scope;

/* ------------------------------------------------------------- selection */

/**
 * Navigates into a PR: opens (or re-activates) its tab. A PR that is already
 * open keeps the UI state it was left with; a new one starts fresh.
 *
 * `identity` is whatever the surface that opened it already knew (a dashboard
 * row, a finder hit) — free, and it means the new tab's label and card carry
 * its title from the first frame instead of waiting for a session or the boot
 * batch. Merged newest-wins, so passing a thin one can never regress a
 * richer snapshot.
 */
export const openPr = (ref: PrTab, identity?: PrIdentity, via?: readonly string[] | null): void => {
  openTab(ref, identity, hasActingAnswer(ref) ? undefined : via);
};

/**
 * Opens a PR tab WITHOUT activating it or leaving the current view — the PR
 * dashboard's ⌘/Ctrl-click and ⇧Enter row actions (design §3.4's "open in a
 * background tab, stay on the dashboard"). This is the case `identity` matters
 * most for: a background tab has no session and may never get one.
 */
export const openPrBackground = (
  ref: PrTab,
  identity?: PrIdentity,
  via?: readonly string[] | null,
): void => {
  openTabBackground(ref, identity, hasActingAnswer(ref) ? undefined : via);
};

/**
 * Opens a PR from free text — `owner/repo#42`, a PR URL, or a bare number
 * (which only the server can scope, to gh's resolved base repo). The route is
 * parse-only, so this resolves in one fast round-trip: the tab opens
 * immediately and the session builds in the background via the tab's own
 * session query (a cold auto-clone takes tens of seconds, and this used to
 * hold the selector open — and the whole UI hostage — for all of it). A
 * build failure lands in `useSessionErrorEscape` (App.tsx): toast + close
 * tab, the same escape every unopenable PR takes. Still single-flighted per
 * text so a double Enter parses once; `openTab` itself dedupes the tab.
 * `under` is the chip the text depends on, if it does.
 */
export const openPrFromText = (
  text: string,
  { background = false, under = {} }: { background?: boolean; under?: TypedUnder } = {},
): Promise<void> =>
  runExclusive(openPrKey(text), async () => {
    const result = await post<OpenPrResult>("/api/pr/open", { ref: text, ...under });
    if (background) openPrBackground(result.ref);
    else openPr(result.ref);
  });

/** Whether the document the active panel shows, of a folder or a stop, has a section for `path`. */
const hasSection = (path: string): boolean => {
  const { dir } = useUi.getState();
  const at = shownStop();
  // What is open since the last review can be in a file that is in the diff no more.
  if (at?.stop.kind === "outstanding") return at.stop.files.some((file) => file.path === path);
  const ofStop = shownStopFiles(at);
  return ofStop === null
    ? dir !== null && underDir(path, dir)
    : ofStop.some((file) => file.path === path);
};

/**
 * Selects a file. In folder view, a file under the document's root just moves
 * the active SECTION (the document stays); a file outside it drops back to the
 * single-file view — the document has no section to land on. So it is in a stop.
 */
const flushOpenDiffDrafts = (): void => {
  const { composer, fileComposerPath, replyTo } = useUi.getState();
  if (composer !== null || fileComposerPath !== null || replyTo !== null) {
    flushActiveDrafts();
  }
};

/** Closes the composer open in the diff, its text kept as a draft; false when there is none. */
export const putAwayComposer = (): boolean => {
  const { composer, fileComposerPath, replyTo } = useUi.getState();
  if (composer === null && fileComposerPath === null && replyTo === null) return false;
  flushActiveDrafts();
  useUi.setState({ composer: null, fileComposerPath: null, replyTo: null });
  return true;
};

export const selectFile = (path: string | null): void => {
  flushOpenDiffDrafts();
  const { dir, panels } = useUi.getState();
  if (path !== null && hasSection(path)) {
    setActivePanelLocation(path, dir, activePanelStopRef(panels));
  } else {
    setActivePanelPath(path);
  }
  if (path) expandAncestors(path);
};

/**
 * The reader picks `path` in the file list. A folder's document always goes to the file's start:
 * its path may not change (picked again after scrolling away, or a line of it was pressed), and
 * the document scrolls by itself only on a change.
 */
export const pickFile = (path: string): void => {
  if (!hasSection(path)) {
    readerChose();
    selectFile(path);
    return;
  }
  void jump(() => ({ kind: "diff", path, target: { kind: "file-start" }, loadGated: false }), {
    record: false,
  });
};

/** Opens `path` in a new split panel beside the active one (middle/ctrl+click). */
export const openInSplit = (path: string): void => {
  openSplitPanel(path);
  expandAncestors(path);
};

/** Opens a historical file snapshot at an exact revision in a pinned split panel. */
export const viewFileAtCommit = (path: string, rev: string, line?: number | null): void => {
  const { pr, activeCommit } = useUi.getState();
  void jump(() => ({ kind: "blob", path, rev, line }), {
    record: pr !== null && activeCommit === null,
  });
};

const cachedCommitDetail = (
  scope: ReadScope,
  repoPath: string,
  oid: string,
  parent: string = "first",
): CommitDetailPayload | undefined => {
  const fromScope = queryClient.getQueryData(
    repoCommitDetailQuery(scope, repoPath, oid, parent).queryKey,
  );
  if (fromScope) return fromScope;
  if (scope.kind === "pr") {
    const session = queryClient.getQueryData(sessionQuery(scope.pr).queryKey);
    if (session?.snapshotId) {
      return queryClient.getQueryData(
        commitDetailQuery(scope.pr, session.snapshotId, oid, parent).queryKey,
      );
    }
  }
  return undefined;
};

/** Canonicalizes explicit first-parent OIDs to `undefined` so omitted `"first"` and `parents[0]` match. */
const normalizedCommitParent = (
  c: CommitRefPayload & { scope?: ReadScope },
): string | undefined => {
  if (!c.parent) return undefined;
  const scope = commitTabScope(c);
  const detail =
    cachedCommitDetail(scope, c.repoPath, c.oid, c.parent) ??
    cachedCommitDetail(scope, c.repoPath, c.oid, "first");
  if (detail && detail.parents[0] && c.parent === detail.parents[0]) return undefined;
  return c.parent;
};

/** The same view: one commit compared with one parent under one read scope. */
const sameCommitView = (
  a: CommitRefPayload & { scope?: ReadScope },
  b: CommitRefPayload & { scope?: ReadScope },
): boolean =>
  sameReadScope(commitTabScope(a), commitTabScope(b)) &&
  isPrRepo(a, b.repoPath) &&
  a.oid === b.oid &&
  normalizedCommitParent(a) === normalizedCommitParent(b);

let tabsMade = 0;
const newTabId = (): string => `commit-tab-${Date.now().toString(36)}-${++tabsMade}`;

/**
 * Opens a dedicated commit inspection session, optionally compared with a
 * given parent, focused on a line, and placed in a line's history (`nav`).
 */
export const openCommitSession = (
  repoPath: string,
  oid: string,
  path?: string,
  extra: Pick<CommitRefPayload, "parent" | "focus" | "nav"> & { scope?: ReadScope } = {},
): void => {
  flushActiveDrafts();
  const current = useUi.getState();
  const currentPr = current.pr;
  const scope: ReadScope =
    extra.scope ??
    (current.activeCommit !== null
      ? commitTabScope(current.activeCommit)
      : currentPr !== null
        ? prReadScope(currentPr)
        : GLOBAL_READ_SCOPE);
  const targetPath = extra.focus?.path ?? path ?? current.path ?? undefined;
  const currentCommits = current.commitTabs ?? [];
  // A tab already showing this view (under the same scope) takes it again, in place.
  const existing = currentCommits.find((c) =>
    sameCommitView(c, { repoPath, oid, ...extra, scope }),
  );
  const commitRef: CommitTab = {
    repoPath,
    oid,
    path: targetPath,
    ...extra,
    scope,
    tab: existing ? existing.tab : newTabId(),
  };
  const nextCommits = existing
    ? currentCommits.map((c) => (c === existing ? commitRef : c))
    : [...currentCommits, commitRef];
  useUi.setState((state) => ({
    activeCommit: commitRef,
    launchTarget: "done",
    commitTabs: nextCommits,
    searches: retargetSearch(state.searches, commitRef, { sameView: true }),
    commitBlobPanelId: null,
    commitActiveSurface: "diff",
    lastReviewRef: currentPr ?? state.lastReviewRef,
    blamePanelOpen: false,
    hoveredBlameOid: null,
  }));
};

/**
 * Unified commit-SHA click handler across `BlamePanel`, `DiffPane` blame gutter,
 * and `BlobPane` blame gutter:
 * - In PR review (`activeCommit === null`), when `oid` belongs to the open PR and
 *   no standalone walk (`nav`) or modifier was requested, selects `oid` in the
 *   PR commit rail (and jumps to `focus` when inside a diff).
 * - Otherwise opens or focuses `oid` in `CommitViewer`.
 */
export const activateBlamedCommit = (
  repoPath: string,
  oid: string,
  path?: string,
  extra: Pick<CommitRefPayload, "parent" | "focus" | "nav"> & {
    standalone?: boolean;
    fromBlob?: boolean;
  } = {},
): void => {
  const { pr, activeCommit } = useUi.getState();
  if (!extra.standalone && !extra.nav && activeCommit === null && isPrRepo(pr, repoPath)) {
    const session = getSession();
    if (session && sessionHasCommit(session, oid)) {
      useUi.setState({ blamePanelOpen: false, hoveredBlameOid: null });
      if (!extra.fromBlob && extra.focus) {
        const inScope = filesInScope(session, oid).find(
          (f) => f.path === extra.focus!.path || f.oldPath === extra.focus!.path,
        );
        if (inScope) {
          void jump(() => ({
            kind: "diff",
            scope: oid,
            path: inScope.path,
            target: {
              kind: "line",
              side: extra.focus!.side ?? "RIGHT",
              line: extra.focus!.line,
            },
            widenContext: true,
          }));
          return;
        }
      }
      switchScope(oid);
      return;
    }
  }
  const { standalone: _s, fromBlob: _b, ...commitExtra } = extra;
  openOrFocusCommit(repoPath, oid, path, commitExtra);
};

/**
 * Opens `oid` in a commit tab, or when `activeCommit` already shows the same
 * `(repoPath, oid, parent)` view, focuses `(path, line)` in place without
 * discarding an open snapshot sidebar.
 */
export const openOrFocusCommit = (
  repoPath: string,
  oid: string,
  path?: string,
  extra: Pick<CommitRefPayload, "parent" | "focus" | "nav"> = {},
): void => {
  const current = useUi.getState().activeCommit;
  if (
    current &&
    sameCommitView(current, {
      repoPath,
      oid,
      scope: commitTabScope(current),
      ...(extra.parent ? { parent: extra.parent } : {}),
    })
  ) {
    const targetPath = extra.focus?.path ?? path;
    const detail = cachedCommitDetail(
      commitTabScope(current),
      repoPath,
      current.oid,
      current.parent ?? "first",
    );
    if (extra.focus) {
      const inCommit = detail
        ? detail.files.find((f) => f.path === extra.focus!.path || f.oldPath === extra.focus!.path)
        : { path: extra.focus.path };
      if (inCommit) {
        focusCommitFileLine(inCommit.path, extra.focus.line, {
          side: extra.focus.side,
          fullContext: extra.focus.fullContext ?? true,
          nav: extra.nav,
        });
      } else {
        setCommitActiveSurface("diff");
      }
    } else if (targetPath) {
      const inCommit = detail
        ? detail.files.find((f) => f.path === targetPath || f.oldPath === targetPath)
        : { path: targetPath };
      if (inCommit) selectCommitFile(inCommit.path);
      else setCommitActiveSurface("diff");
    } else {
      setCommitActiveSurface("diff");
    }
    useUi.setState({ blamePanelOpen: false, hoveredBlameOid: null });
    return;
  }
  openCommitSession(repoPath, oid, path, extra);
};

/**
 * Resolves `ask` via `GET line-before` inside `jump()` (so departure is captured
 * synchronously and concurrent navigations cancel stale answers) and opens the
 * file as it existed in the blamed commit's parent.
 */
export const openLineBeforeSnapshot = (ask: LineBeforeAsk): void => {
  const { pr, activeCommit } = useUi.getState();
  void jump(
    async () => {
      try {
        const before = await fetchLineBefore(ask);
        if (before.kind === "none") {
          toast(LINE_BEFORE_NONE_TEXT[before.reason]);
          return null;
        }
        if (before.kind === "retry") {
          toast(`${retryText(before.reason)} — try again`);
          return null;
        }
        if (before.kind === "likely") {
          toast("Likely previous version");
        } else if (before.kind === "nearest") {
          toast("This line was rewritten here — showing the nearest line");
        }
        return { kind: "blob", path: before.path, rev: before.parent, line: before.line };
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
        return null;
      }
    },
    { record: pr !== null && activeCommit === null },
  );
};

/**
 * Shows `next` in the active commit tab, in place (a step through a line's
 * history). Only that tab changes, whatever the other tabs show.
 */
const replaceActiveCommit = (next: CommitRefPayload & { scope?: ReadScope }): void => {
  useUi.setState((state) => {
    const current = state.activeCommit;
    const tabs = state.commitTabs ?? [];
    const tab = current ? current.tab : newTabId();
    const scope = next.scope ?? current?.scope;
    const shown: CommitTab = { ...next, ...(scope !== undefined ? { scope } : {}), tab };
    return {
      activeCommit: shown,
      commitBlobPanelId: null,
      commitActiveSurface: "diff",
      hoveredBlameOid: null,
      commitTabs: current
        ? tabs.map((other) => (other.tab === tab ? shown : other))
        : [...tabs, shown],
      searches: retargetSearch(state.searches, shown),
    };
  });
};

/**
 * Selects, scrolls to and flashes `line` of `path` in the active commit tab
 * (on `side`; widened to the whole file first when `fullContext`). Each call
 * bumps `focus.seq`, so a second jump to the same line lands again.
 */
export const focusCommitFileLine = (
  path: string,
  line: number,
  options: { side?: Side; fullContext?: boolean; nav?: CommitRefPayload["nav"] } = {},
): void => {
  useUi.setState((state) => {
    const current = state.activeCommit;
    if (!current) return state;
    const { desiredPath: _desired, ...rest } = current;
    const shown: CommitTab = {
      ...rest,
      path,
      ...(options.nav ? { nav: options.nav } : {}),
      ...(rest.blob ? { activeSurface: "diff" as const } : {}),
      focus: {
        path,
        line,
        side: options.side ?? "RIGHT",
        ...(options.fullContext ? { fullContext: true } : {}),
        seq: (current.focus?.seq ?? 0) + 1,
      },
    };
    return {
      activeCommit: shown,
      commitActiveSurface: "diff",
      commitTabs: (state.commitTabs ?? []).map((tab) => (tab.tab === current.tab ? shown : tab)),
    };
  });
};

/** Selects `path` in the active commit tab (clearing any one-shot line focus). */
export const selectCommitFile = (path: string): void => {
  useUi.setState((state) => {
    const current = state.activeCommit;
    if (!current) return state;
    const { focus: _focus, desiredPath: _desired, ...rest } = current;
    const shown: CommitTab = {
      ...rest,
      path,
      ...(rest.blob ? { activeSurface: "diff" as const } : {}),
    };
    return {
      activeCommit: shown,
      commitActiveSurface: "diff",
      focusLine: null,
      flashLine: null,
      lineSelection: null,
      commitTabs: (state.commitTabs ?? []).map((tab) => (tab.tab === current.tab ? shown : tab)),
    };
  });
};

/** Switches which parent a merge commit is compared against in the active commit tab. */
export const selectCommitParent = (parent: string): void => {
  const current = useUi.getState().activeCommit;
  if (!current) return;
  const detail = cachedCommitDetail(
    commitTabScope(current),
    current.repoPath,
    current.oid,
    current.parent ?? "first",
  );
  const canonicalParent = detail?.parents[0] && parent === detail.parents[0] ? undefined : parent;
  if (normalizedCommitParent(current) === canonicalParent) return;
  const {
    tab: _tab,
    blob: _blob,
    activeSurface: _surface,
    focus: _focus,
    parent: _oldParent,
    ...rest
  } = current;
  replaceActiveCommit({
    ...rest,
    ...(canonicalParent ? { parent: canonicalParent } : {}),
  });
};

/** Returns to a commit tab exactly as it was left: its parent, line, snapshot and history. */
export const activateCommitTab = (tab: CommitTab): void => {
  const currentPr = useUi.getState().pr;
  const blob = tab.blob ?? null;
  useUi.setState((state) => ({
    activeCommit: tab,
    launchTarget: "done",
    commitBlobPanelId: blob?.id ?? null,
    commitActiveSurface: blob ? (tab.activeSurface ?? "diff") : "diff",
    lastReviewRef: currentPr ?? state.lastReviewRef,
    blamePanelOpen: false,
    hoveredBlameOid: null,
  }));
};

/** `Earlier change to this line`: opens the step before, remembering this one for Later. */
export const stepToEarlierCommit = (earlier: Omit<CommitRefPayload, "later">): void => {
  const current = useUi.getState().activeCommit;
  if (!current) return;
  const { later = [], tab: _tab, blob: _blob, activeSurface: _surface, ...here } = current;
  replaceActiveCommit({ ...earlier, later: [here, ...later] });
};

/**
 * `Previous commit` / `Next commit`: shows a neighbouring commit in the
 * active tab, remembering the tracked file across commits that didn't touch it.
 * A plain commit view: the line history the tab was following stays behind.
 */
export const stepToCommit = (
  oid: string,
  path: string | undefined,
  options: { mode?: "preserve" | "replace" | "clear" } = {},
): void => {
  const current = useUi.getState().activeCommit;
  if (!current) return;
  const mode = options.mode ?? "preserve";
  const trackedPath =
    mode === "clear" ? undefined : mode === "replace" ? path : (current.desiredPath ?? path);
  replaceActiveCommit({
    repoPath: current.repoPath,
    oid,
    ...(trackedPath === undefined ? {} : { path: trackedPath, desiredPath: trackedPath }),
  });
};

/** Synchronizes `activeCommit.desiredPath` when a stepped-to commit resolved a rename. */
export const syncCommitDesiredPath = (resolvedPath: string): void => {
  useUi.setState((state) => {
    const current = state.activeCommit;
    if (!current?.desiredPath || current.desiredPath === resolvedPath) return state;
    const shown: CommitTab = { ...current, path: resolvedPath, desiredPath: resolvedPath };
    return {
      activeCommit: shown,
      commitTabs: (state.commitTabs ?? []).map((t) => (t.tab === current.tab ? shown : t)),
    };
  });
};

/** `Later change`: returns to the step Earlier left. */
export const stepToLaterCommit = (): void => {
  const current = useUi.getState().activeCommit;
  const [next, ...rest] = current?.later ?? [];
  if (!next) return;
  replaceActiveCommit({ ...next, later: rest });
};

/** Closes one commit tab. */
export const closeCommitSession = (tab: CommitTab): void => {
  useUi.setState((state) => {
    const nextCommits = (state.commitTabs ?? []).filter((c) => c.tab !== tab.tab);
    const wasActive = state.activeCommit?.tab === tab.tab;
    const nextActive = wasActive ? (nextCommits[0] ?? null) : state.activeCommit;
    const nextBlob = nextActive?.blob ?? null;
    return {
      commitTabs: nextCommits,
      activeCommit: nextActive,
      searches: dropSearches(state.searches, [commitSearchKey(tab.tab)]),
      ...(wasActive
        ? {
            commitBlobPanelId: nextBlob?.id ?? null,
            commitActiveSurface: nextBlob
              ? (nextActive?.activeSurface ?? "diff")
              : ("diff" as const),
          }
        : {}),
    };
  });
};

/** Returns from commit inspection to the active PR review. */
export const returnToPrReview = (): void => {
  const state = useUi.getState();
  const target =
    state.lastReviewRef && state.tabs.some((tab) => tab.locator === state.lastReviewRef!.locator)
      ? state.lastReviewRef
      : (state.tabs[0] ?? null);
  useUi.setState({
    activeCommit: null,
    commitBlobPanelId: null,
    commitActiveSurface: "diff",
    blamePanelOpen: false,
    hoveredBlameOid: null,
    ...(target ? {} : { pr: null }),
  });
  if (target) {
    openTab(target, state.identities[target.locator]);
  }
};

/**
 * Re-resolves every panel's contents for the CURRENT scope from that scope's
 * memory (`lib/scopeMemory.ts`), and adopts the result. Reads `state.scope`, so
 * the scope must already be set.
 */
/**
 * A scope's view moved (its resolution token changed): when it is the active
 * tab's current scope, the file set may have changed, so the selection is
 * re-checked against it the way a landed view's is.
 */
export const scopeViewMoved = (prKeyString: string, scope: string): void => {
  const { pr, scope: current, booted } = useUi.getState();
  if (pr && prQueryKey(pr) === prKeyString && current === scope && booted) {
    applyScopeMemory("current", { keepActivePanel: currentNav() !== null });
  }
};

const applyScopeMemory = (
  prefer: ScopePreference,
  { keepActivePanel = false }: { keepActivePanel?: boolean } = {},
): void => {
  const state = useUi.getState();
  const { scope } = state;
  const kept = resolvePanels(state.locations[scope], state.panels, currentVisible(), prefer);
  const resolved = leaveStops(
    kept,
    ({ id, path, stop }) =>
      !(keepActivePanel && id === state.panels.active) &&
      stopNow({ scope, path, stop }) === undefined,
  );
  if (resolved !== kept) toast(NOT_IN_STOP);
  if (keepActivePanel) {
    // An explicit jump or restore already claimed the active panel: resolve
    // only inactive split panels from scope memory, inside `navMutate` so the
    // running navigation transaction is never cancelled.
    const activePanel = state.panels.panels.find((p) => p.id === state.panels.active);
    const merged: PanelLayout = activePanel
      ? {
          active: state.panels.active,
          panels: resolved.panels.map((p) => (p.id === activePanel.id ? activePanel : p)),
        }
      : resolved;
    navMutate(() => {
      adoptPanelLayout(merged);
    });
    return;
  }
  adoptPanelLayout(resolved);
  const path = activePanelPath(resolved);
  if (path) expandAncestors(path);
};

/**
 * The per-line/per-file UI state a scope switch drops: all of it points into the
 * diff being left. Matches what `setActivePanelPath` clears, which is how the
 * pre-memory scope switch happened to clear it.
 */
/**
 * The per-line/per-file UI state a scope switch drops: all of it points into the
 * diff being left. Matches what `setActivePanelPath` clears, which is how the
 * pre-memory scope switch happened to clear it.
 *
 * With ONE exception: a composer holding unsent text is left OPEN. Its body
 * lives in an uncontrolled textarea whose unmount used to discard it without a
 * word (`lib/store.ts`'s `drafts` now keeps the text, and this keeps the box
 * itself), and a composer whose anchor is not in the current diff simply renders
 * no row — so it costs nothing to carry, and coming back to the scope brings it
 * back where it was. An explicit dismissal (Escape, Cancel) or a successful post
 * is what closes it and drops the draft.
 */
const clearedByScopeSwitch = (state: UiState): Partial<UiState> => {
  const panels = leaveStops(state.panels);
  const composer = state.composer;
  const keepLine =
    composer !== null &&
    // The trace starts again at its root in the new scope, so a composer on its rows closes; its
    // text is a draft.
    composer.panelId !== "rabbit-hole" &&
    state.drafts[composerDraftKey(composer)] !== undefined;
  const session = getSession();
  const keepFile =
    state.fileComposerPath !== null &&
    (state.drafts[fileDraftKey(state.fileComposerPath)] !== undefined ||
      fileDraftForScopePath(
        state.drafts,
        state.draftMeta,
        session,
        state.scope,
        state.fileComposerPath,
      ) !== null);
  return {
    composer: keepLine ? composer : null,
    fileComposerPath: keepFile ? state.fileComposerPath : null,
    lineSelection: null,
    focusLine: null,
    noteForm: null,
    panels,
    dir: activePanelDir(panels),
  };
};

/**
 * The one deferred scope switch that may be outstanding, or null.
 *
 * A fetched scope (a range, "since my review") whose view isn't loaded yet
 * can't be resolved at switch time, so the preference the switch was made with
 * waits here for `adoptRangeView`. Its ABSENCE means "not a deferred switch" —
 * a plain refetch of a scope the user is already sitting in, which must keep
 * the current selection rather than yank it back to where that scope was last
 * LEFT.
 *
 * One slot, not a map: only the ACTIVE tab's scope can change, so only one
 * switch can ever be waiting. That also bounds the thing — a slot left by a
 * closed tab can never be consumed (the `prKey` is checked) and is replaced by
 * the next deferred switch — and it is cleared explicitly the moment the fetch
 * fails, so a later refetch of the same scope is never mistaken for a switch
 * into it.
 */
let pendingResolve: {
  prKey: string;
  scope: string;
  prefer: ScopePreference;
  keepActivePanel: boolean;
} | null = null;

/** True while `scope`'s deferred resolve is still waiting for its view. */
const resolvePending = (prKey: string, scope: string): boolean =>
  pendingResolve !== null && pendingResolve.prKey === prKey && pendingResolve.scope === scope;

/** Takes the pending preference for `scope`, clearing the slot. */
const takePendingResolve = (
  prKey: string,
  scope: string,
): { prefer: ScopePreference; keepActivePanel: boolean } | null => {
  const waiting = pendingResolve;
  if (waiting === null || waiting.prKey !== prKey || waiting.scope !== scope) return null;
  pendingResolve = null;
  return { prefer: waiting.prefer, keepActivePanel: waiting.keepActivePanel };
};

/**
 * The one way the scope changes. Every caller — a rail click, `]`/`[`, a
 * since-scope selection, a deep link, the review inbox, a note, a search
 * result, a blame commit — comes through here, because leaving a scope is what
 * records where it was left:
 *
 * 1. save the outgoing scope's panel contents in `locations`;
 * 2. set the scope, clearing every piece of UI state anchored to the diff being
 *    left — the composer, a gutter range selection, the focused line, an open
 *    file composer and an open note form all name a line (or a file) of the
 *    old scope's diff;
 * 3. resolve each panel's new contents (see `resolvePanels` for the precedence
 *    — an explicit jump target is applied by the CALLER afterwards, and wins);
 * 4. a fetched scope whose view isn't loaded defers step 3 to `adoptRangeView`.
 *
 * By default the file the user is on is kept ahead of what the target scope
 * remembers (see `ScopePreference`).
 */
export const switchScope = (
  scope: string,
  {
    prefer = "current",
    claimActivePanel = false,
  }: { prefer?: ScopePreference; claimActivePanel?: boolean } = {},
): void => {
  flushActiveDrafts();
  const state = useUi.getState();
  // Selecting the scope you are already in is a no-op, not a re-pick: it must
  // not shuffle inactive panels (or the active file) under the user.
  if (state.scope === scope) return;
  sayTraceCommentKept();
  // Before the first file pick there is nothing to remember and nothing to
  // resolve against — `useFileBoot` owns the initial selection, including a
  // deep link's own `file=`/`dir=`, and re-resolving here would throw away the
  // restored panel layout it reads.
  if (!state.booted) {
    useUi.setState({ scope, ...clearedByScopeSwitch(state) });
    return;
  }
  const prKey = state.pr ? state.pr.locator : null;
  // A scope we are leaving with its own resolve still pending never got its
  // files: the panels still hold the PREVIOUS scope's, so recording them would
  // overwrite that scope's real memory with a file it never showed. Every
  // refresh drops the cached range views, so entering a range (or `since:`)
  // through the deferred path is the ordinary way in, not a corner.
  const stalePanels = prKey !== null && resolvePending(prKey, state.scope);
  const locations =
    !stalePanels && worthRemembering(state.panels)
      ? record(state.locations, state.scope, remember(state.panels))
      : state.locations;
  useUi.setState({ scope, locations, ...clearedByScopeSwitch(state) });
  if (isFetchedScope(scope) && !rangeViewOf(getSession(), scope)) {
    if (prKey !== null) {
      pendingResolve = { prKey, scope, prefer, keepActivePanel: claimActivePanel };
    }
    return;
  }
  pendingResolve = null;
  applyScopeMemory(prefer, { keepActivePanel: claimActivePanel });
};

/**
 * A commit-rail click: plain selects the single commit; shift-click (like
 * GitHub's commits tab) extends the current scope to a contiguous range
 * between the active commit and the clicked one, either order.
 */
export const selectCommit = (oid: string, extend = false): void => {
  if (!extend) {
    switchScope(oid);
    return;
  }
  const session = getSession();
  switchScope(session ? extendScopeTo(session.commits, useUi.getState().scope, oid) : oid);
};

/**
 * Cancels every in-flight view fetch of `ref` whose scope `matches`: the
 * server replaced that scope's baseline after the request went out (design
 * 2026-09-24 §5), so its response describes a baseline that no longer exists.
 * The next `ensureRangeView` asks again.
 */
export const supersedeRangeFetches = (
  ref: PrLocated,
  matches: (scope: string) => boolean,
): void => {
  const session = queryClient.getQueryData(sessionQuery(ref).queryKey);
  const scopes = new Set<string>();
  for (const rev of session?.sinceRevs ?? []) {
    const scope = `since:${rev}`;
    if (matches(scope)) scopes.add(scope);
  }
  for (const c of session?.commits ?? []) {
    if (matches(c.oid)) scopes.add(c.oid);
  }
  for (const s of openRangeScopes(ref)) {
    if (matches(s)) scopes.add(s);
  }
  const snapshotId = session?.snapshotId ?? "unbound";
  const ws = session?.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  for (const scope of scopes) {
    void queryClient.cancelQueries({
      queryKey: rangeViewQuery(ref, snapshotId, scope, ws).queryKey,
      exact: true,
    });
  }
};

/**
 * Merges a fetched range view into the cached session and, when that range is
 * the active tab's current scope, resolves its panel contents — the deferred
 * step 3 of a `switchScope` that had no file list to resolve against yet.
 *
 * Which preference that switch asked for is remembered in
 * `pendingResolve`; its ABSENCE means this is a plain refetch of a scope
 * the user is already sitting in (a session refresh drops the cached ranges),
 * where the current selection must survive rather than snap back to wherever
 * the scope was last left.
 */
/**
 * A fetched view landed: when that scope is the active tab's current one,
 * resolve its panel contents — the deferred step 3 of a `switchScope` that had
 * no file list to resolve against yet. Which preference that switch asked for
 * is remembered in `pendingResolve`; its ABSENCE means a plain load of a scope
 * the user is already in, where the current selection must survive.
 */
const viewLanded = (ref: PrLocated, scope: string, _payload: RangeViewPayload): void => {
  const pending = takePendingResolve(ref.locator, scope);
  if (isActive(ref) && useUi.getState().scope === scope && useUi.getState().booted) {
    applyScopeMemory(pending?.prefer ?? "current", {
      keepActivePanel: pending?.keepActivePanel === true || currentNav() !== null,
    });
  }
};

/**
 * Ensures the fetched view for `scope` — a commit range, or "since my last
 * review" — is loaded into its query; a no-op for every other scope and for
 * already-loaded views (the query dedupes a fetch in flight). A failure
 * (unknown commits after a refresh, a hand-edited deep link) drops the active
 * tab back to "All changes" rather than leaving a scope with no files.
 *
 * A failure for a scope that ISN'T on screen still can't toast — the rail
 * PREFETCHES the since view for its churn and counts, and a toast about a
 * scope the user isn't looking at is noise — but it must not be invisible
 * either: the view query's error state is the record, and the rail entry
 * renders its own retry affordance. `retryScopeView` is that retry.
 */
export const ensureRangeView = (ref: PrLocated, scope: string): void => {
  if (fetchedScopeQuery(scope) === null) return;
  const session = queryClient.getQueryData(sessionQuery(ref).queryKey);
  if (!session) return;
  const snapshotId = session.snapshotId ?? "unbound";
  const ws = session.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  const def = rangeViewQuery(ref, snapshotId, scope, ws);
  const cached = queryClient.getQueryData(def.queryKey);
  if (cached !== undefined) {
    if (queryClient.getQueryState(def.queryKey)?.isInvalidated) {
      need(ref, { kind: "range", scope }, "fresh");
    }
    return;
  }
  // A recorded failure waits for an explicit retry, never every re-render.
  if (rangeViewFailed(ref, scope)) return;
  // A refresh cancels a fetch in flight and asks again: wait for that one.
  const load = (): Promise<RangeViewPayload> =>
    queryClient
      .fetchQuery({ ...def, staleTime: 0 })
      .catch((error: unknown) => (isCancelledError(error) ? load() : Promise.reject(error)));
  load()
    .then((payload) => viewLanded(ref, scope, payload))
    .catch((error: unknown) => {
      // The view will never arrive, so the switch that was waiting for it is
      // over: a later refetch of this same scope must read as a plain refetch,
      // not as a switch into it (which would yank the selection back to
      // wherever the scope was last left).
      takePendingResolve(ref.locator, scope);
      if (isActive(ref) && useUi.getState().scope === scope) {
        toast(`Could not load commit range: ${message(error)}`);
        switchScope("head");
      }
    });
};

/** Clears a fetched scope's recorded failure and asks for it again. */
export const retryScopeView = (ref: PrLocated, scope: string): void => {
  const session = queryClient.getQueryData(sessionQuery(ref).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  const ws = session?.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  void queryClient
    .resetQueries({ queryKey: rangeViewQuery(ref, snapshotId, scope, ws).queryKey, exact: true })
    .then(() => ensureRangeView(ref, scope));
};

/**
 * j/k. In folder view navigation stays within the document: it moves between
 * its file sections (clamped at the folder's edges) rather than wandering out
 * into files the document doesn't show.
 */
export const moveFile = (delta: number): void => {
  const state = useUi.getState();
  if (state.activeCommit) {
    const c = state.activeCommit;
    const parent = c.parent ?? "first";
    const detail = cachedCommitDetail(commitTabScope(c), c.repoPath, c.oid, parent);
    if (!detail || detail.files.length === 0) return;
    const sorted = detail.files.toSorted((a, b) => a.path.localeCompare(b.path));
    const currentPath = panelModelPath(COMMIT_MAIN_PANEL_ID) ?? c.path ?? sorted[0]!.path;
    const index = sorted.findIndex((f) => f.path === currentPath);
    const next =
      sorted[Math.min(Math.max((index === -1 ? 0 : index) + delta, 0), sorted.length - 1)];
    if (next) selectCommitFile(next.path);
    return;
  }
  if (isWalking()) {
    goToStop(delta > 0 ? 1 : -1);
    return;
  }
  const { dir } = state;
  const ordered = orderedVisible();
  const files = dir === null ? ordered : filesUnderDir(ordered, dir);
  const index = files.findIndex((file) => file.path === useUi.getState().path);
  const next = files[Math.min(Math.max(index + delta, 0), files.length - 1)];
  if (next) selectFile(next.path);
};

export const moveCommit = (delta: number): void => {
  const session = getSession();
  if (!session) return;
  const scope = useUi.getState().scope;
  // From a range, [ / ] collapse to the range's edge commit — simple and
  // predictable, and a second press walks on from there as usual.
  const parsed = parseScope(scope);
  if (parsed?.kind === "range") {
    switchScope(delta < 0 ? parsed.from : parsed.to);
    return;
  }
  // Rail order, so [ / ] walk exactly what the rail shows — the since entry
  // included, when the session offers one.
  const since = sinceScopeOf(session);
  const scopes = [
    "head",
    ...(since === null ? [] : [since]),
    ...session.commits.map((commit) => commit.oid),
  ];
  const index = scopes.indexOf(scope);
  const next = scopes[Math.min(Math.max(index + delta, 0), scopes.length - 1)];
  if (next) switchScope(next);
};

/* ------------------------------------------------------------ folder view */

/**
 * Sends the reader to a file, and optionally a line within it — the
 * destination of a GitHub blob permalink written in a comment body (see
 * `lib/commentLinkTarget.ts`).
 *
 * `focusLine` is a line KEY, not a number. A blob permalink addresses the
 * file's contents at a revision, which is the RIGHT (new) side of the diff;
 * pointing it at LEFT would land on the pre-change text the link never cited.
 */
export const goToFileLine = (path: string, line: number | null): void => {
  void jump(() => ({
    kind: "diff",
    path,
    target: line !== null ? { kind: "line", side: "RIGHT", line } : { kind: "file-start" },
    widenContext: line !== null,
  }));
};

/**
 * Opens the folder ("document") view rooted at `dir` ("" = the whole scope)
 * in the active panel. The active file stays the active section when it lives
 * under the folder; otherwise the first unreviewed file under it is picked.
 */
export const openFolderView = (dir: string): void => {
  flushOpenDiffDrafts();
  const { path: open, focusLine, pr, panels, filter } = useUi.getState();
  // From a stop, the file can be one that is gone, or that the filter hides: no section is its own.
  const isThere = !isOnStop() || (fileEntry(open) !== null && matchesPathQuery(open!, filter));
  const current = isThere ? open : null;
  const prKey = pr ? pr.locator : "none";
  const currentPanelId = panels.active;
  const saved = panelAnchors.get(`${prKey}|${currentPanelId}`) ?? panelAnchors.get(`${prKey}|main`);

  const files = filesUnderDir(currentVisible(), dir);
  const path =
    current !== null && underDir(current, dir)
      ? current
      : (files.find((file) => !file.reviewed)?.path ?? files[0]?.path ?? null);

  let targetFocusLine = current === path ? focusLine : null;
  if (!targetFocusLine && saved && path) {
    targetFocusLine = placeRowIn(saved, path, null);
    if (targetFocusLine === null && current === path) targetFocusLine = saved.focusLine;
  }

  setActivePanelLocation(path, dir);
  if (path) expandAncestors(path);
  if (targetFocusLine) {
    useUi.setState({ focusLine: targetFocusLine });
  }
};

/** Shows `stop` of a walkthrough in the panel, at a line of one of its files or its start. */
export const openStop = (
  stop: StopRef,
  { path, at = null }: { path: string; at?: { side: Side; line: number } | null },
  panelId?: string,
): void => {
  bringOnPage(stop.id, path);
  void jump(() => ({
    kind: "diff",
    path,
    stop,
    ...(panelId === undefined ? {} : { panelId }),
    target: at === null ? { kind: "file-start" } : { kind: "line", ...at },
  }));
};

/** Leaves folder view, keeping the active section's file as the single file. */
export const closeFolderView = (): void => {
  flushOpenDiffDrafts();
  const { path, dir, focusLine, pr, panels } = useUi.getState();
  const prKey = pr ? pr.locator : "none";
  const currentPanelId = panels.active;
  const saved = panelAnchors.get(`${prKey}|${currentPanelId}`) ?? panelAnchors.get(`${prKey}|main`);

  let targetFocusLine = focusLine;
  if (!targetFocusLine && saved && path) {
    // None when they were reading another file: this one opens where it was last read.
    targetFocusLine = placeRowIn(saved, path, null);
  }

  if (dir !== null) setActivePanelPath(path);
  if (targetFocusLine) {
    useUi.setState({ focusLine: targetFocusLine });
  }
};

/** Single-file ↔ folder view for the active panel (`f`, or the header button).
 * Entering folder view roots the document at the active file's directory. */
export const toggleFolderView = (): void => {
  if (isOnStop()) {
    toast("A stop already shows its files on one page");
    return;
  }
  const { dir, path } = useUi.getState();
  if (dir !== null) closeFolderView();
  else openFolderView(path ? directoryOf(path) : "");
};

/**
 * A click inside a folder-view section makes that section's file that PANEL's
 * active file — the hash, composer, notes, and reviewed toggle follow it
 * once the panel is active. Panel-id-aware: Dockview activates a panel on
 * focus, which fires AFTER mousedown, so at mousedown time the previously
 * active panel would otherwise take the write (corrupting its own file). No
 * scroll: the user is already looking at the section.
 */
export const activateSection = (path: string, panelId?: string): void => {
  const state = useUi.getState();
  const id = panelId ?? state.panels.active;
  const panel = state.panels.panels.find((entry) => entry.id === id);
  if (!panel || panel.dir === null || panel.path === path) return;
  setPanelSection(id, path);
};

/* -------------------------------------------------------------- reviewed */

/** How long to wait after kicking off an implicit Viewed push before checking whether it failed. */
const SYNC_STATUS_CHECK_DELAY_MS = 1500;

/**
 * After the server kicks off an implicit push of the given paths to
 * GitHub's Viewed state (see `pushImplicitViewed` in `src/engine.ts`), waits
 * a beat and checks whether any of them ended up failed — success is quiet
 * (implicit means quiet), but a failure gets a toast. The status URL is
 * captured by the caller before scheduling, since the active PR can change
 * before this fires.
 */
/**
 * The last stale epoch toasted per PR status-URL: one toast per stale
 * episode, not per mark. Epoch-based (the server counts episodes
 * monotonically) rather than a seen/cleared boolean, so a new episode that
 * begins before any check ever observes the cleared window between the two
 * still toasts.
 */
const staleToastedEpoch = new Map<string, number>();

const checkSyncStatus = (statusUrl: string, paths: string[]): void => {
  if (paths.length === 0) return;
  setTimeout(() => {
    api<SyncStatusPayload>(statusUrl)
      .then((status) => {
        if (status.staleSkipped) {
          // The push was dropped, not failed: the PR moved upstream and the
          // verdicts were computed against a head the user is no longer
          // looking at. Refreshing runs the reconciliation that converges
          // GitHub — and bumps into the next episode's epoch if it happens again.
          if (status.staleEpoch > (staleToastedEpoch.get(statusUrl) ?? 0)) {
            staleToastedEpoch.set(statusUrl, status.staleEpoch);
            toast("PR changed upstream — refresh to sync viewed state");
          }
          return;
        }
        if (paths.some((path) => status.failed.includes(path))) {
          toast("Couldn't sync viewed state to GitHub — will retry");
        }
      })
      .catch(() => {});
  }, SYNC_STATUS_CHECK_DELAY_MS);
};

/** What a review write toasts when the session it pins revisions from has not loaded. */
const REVIEW_NOT_READY_TOAST = "Review marks are not ready yet";

/**
 * The scope's resolved head, which every file check pins as `expectedHead`:
 * the session head for All changes and since-my-review, the commit for a
 * commit view, the range's last commit for a range — what the server
 * resolves the same scope string to, so a push the reviewer hasn't loaded
 * rejects the write instead of applying it to lines they never saw.
 */
const expectedHeadFor = (session: SessionWithRanges, scope: string): string =>
  scopeRevs(session, scope).head;

const payloadHeadIdentity = (value: unknown): string | undefined => {
  if (typeof value === "object" && value !== null && "identities" in value) {
    const ids = value.identities;
    if (typeof ids === "object" && ids !== null && "head" in ids && typeof ids.head === "string") {
      return ids.head;
    }
  }
  return undefined;
};

/**
 * Starts a file check at click time: its optimism joins the PR's pending
 * review writes (composed on read, pending-optimism spec §2) and shows at
 * once, whatever is still queued ahead; its request waits its turn on the
 * PR's review-write queue. `request` runs in that turn; it gets the revision
 * the reviewer saw and returns the server's answer, which is stored before
 * the optimism leaves the list and `landed` sees it. A failed request only
 * removes the optimism, and rejects.
 */
const checkFamilyBSnapshot = (
  pr: PrLocated,
  entry: PendingReview,
  responseSnapshotId?: string,
): boolean => {
  const decision = evaluateMutationSnapshot(pr, entry.requestedPin, responseSnapshotId);
  if (decision.kind === "local-mismatch") {
    removePending(pr, entry);
    return false;
  }
  if (decision.kind === "server-conflict") {
    removePending(pr, entry);
    markElsewhere(pr, decision.requestedPin);
    return false;
  }
  return true;
};

/** Whether a queued write's outcome is offered again (`landQueuedReviewWrite`) rather than failed. */
const offeredAgain = (outcome: { kind: string; code?: string }): boolean =>
  outcome.kind === "indeterminate" ||
  outcome.kind === "owner" ||
  (outcome.kind === "refused" && outcome.code === "change_stale");

type RefusedOutcome = Extract<LandedOutcome<unknown>, { kind: "refused" }>;

/** A queued mark or check refused: stale marks are read again, any other refusal is named. */
const markFailed = ({ code, reason }: RefusedOutcome): void => {
  if (code !== "stale_mode" && code !== "stale_revisions") failureToast("Mark failed", reason);
};

/**
 * Lands a queued review write's outcome other than its answer (`entry` its optimism, `identities`
 * what it was drawn against). Committed with its answer lost, it is acknowledged at its receipt.
 * Otherwise its optimism is dropped. Refused, stale marks are read again and `refused` tells why.
 * Any other outcome is the user's to decide: it may have been saved (`indeterminate`), its change
 * could not be read again (`change_stale`), or another owner reopened the change before it was
 * registered (`owner`). The review is read again and `again` sends it anew, by the user's choice
 * only; with no `again`, the outcome is named (unless `quiet`).
 * A write outside the queue whose change was reopened is sent once more by itself, as nothing of
 * it ran and it adds to the review; a queued one never is: it toggles review state the user saw
 * before the change was reopened, which its new owner may have moved since.
 */
const landQueuedReviewWrite = (
  pr: PrLocated,
  entry: PendingReview,
  outcome: Exclude<LandedOutcome<unknown>, { kind: "answered" }>,
  identities: Record<string, string>,
  {
    again,
    quiet = false,
    refused,
  }: {
    again?: () => Promise<unknown>;
    quiet?: boolean;
    refused: (outcome: RefusedOutcome) => void;
  },
): void => {
  if (outcome.kind === "committed") {
    acknowledge(pr, entry, { at: outcome.receipt.committed, epoch: outcome.epoch, identities });
    needAll(pr, outcome.epoch !== epochOf(pr) ? "fresh" : outcome.receipt.committed);
    toast("Saved");
    return;
  }
  removePending(pr, entry);
  if (outcome.kind === "refused" && !offeredAgain(outcome)) {
    if (outcome.code === "stale_mode" || outcome.code === "stale_revisions") {
      invalidateMarks(pr);
      needAll(pr, "fresh");
    }
    refused(outcome);
    return;
  }
  needAll(pr, "fresh");
  const text =
    outcome.kind === "indeterminate"
      ? MAY_NOT_BE_SAVED_TEXT
      : outcome.kind === "owner"
        ? REOPENED_TEXT
        : CHANGE_STALE_TEXT;
  if (again) {
    toast(text, {
      label: outcome.kind === "refused" ? "Try again" : "Send again",
      run: () => void again().catch(() => {}),
    });
  } else if (!quiet) {
    toast(text);
  }
};

const queueCheck = <
  R extends {
    views: readonly FileViewUpdate[];
    summary: ReviewSummary;
    transactionId: string;
    at?: number;
    epoch?: number;
    undoTop?: UndoTop | null;
    identities?: Record<string, string>;
    mode?: WhitespaceMode;
    snapshotId?: string;
  },
>(
  pr: PrLocated,
  cached: SessionWithRanges,
  scope: string,
  verdicts: ReadonlyMap<string, boolean>,
  request: (expectedHead: string, operation: Operation) => Promise<R>,
  landed: (result: R, writeToken: number) => void,
): Promise<void> => {
  const identities = captureIdentities(cached, scope);
  const entry: PendingReview = {
    scope,
    revs: scopeRevs(cached, scope),
    headRevs: scopeRevs(cached, "head"),
    change: { kind: "check", verdicts },
    seq: nextPendingSeq(),
    requestedPin: getNormalizedPin(pr),
  };
  const writeToken = bumpUndoIntentToken();
  const stackEntry = pushServerUndoWrite(pr.locator, writeToken);
  addPending(pr, entry);
  const expectedHead = expectedHeadFor(cached, scope);

  return enqueue<R>(pr, {
    intent: entry,
    send: (operation) => request(expectedHead, operation),
    landed: (outcome) => {
      reviewWriteLanded(pr, writeToken);
      if (outcome.kind === "answered") {
        const answer = outcome.answer;
        if (!checkFamilyBSnapshot(pr, entry, answer.snapshotId)) {
          settleServerUndoWrite(stackEntry, null);
          return;
        }
        settleServerUndoWrite(stackEntry, answer.transactionId);
        const currentRev = cached?.stamp?.revision ?? 0;
        const currentEpoch = cached?.stamp?.epoch ?? 1;
        const at = typeof answer.at === "number" ? answer.at : currentRev + 1;
        const epoch = typeof answer.epoch === "number" ? answer.epoch : currentEpoch;
        acknowledge(pr, entry, {
          at,
          epoch,
          identities: answer.identities ?? identities,
          rows: answer.views,
          summary: answer.summary,
          undoTop: answer.undoTop ?? null,
          ...(answer.mode ? { mode: answer.mode } : {}),
        });
        if (epoch !== epochOf(pr)) {
          needAll(pr, "fresh");
        } else {
          const latest = getSessionFor(pr);
          const currentHeadId = latest?.identities?.head ?? latest?.head;
          const answerHeadId = payloadHeadIdentity(answer) ?? identities["head"];
          const headMoved =
            latest !== undefined &&
            currentHeadId !== undefined &&
            answerHeadId !== undefined &&
            answerHeadId !== currentHeadId;
          if (headMoved) {
            needAll(pr, "fresh");
          } else {
            needAll(pr, at);
          }
        }
        landed(answer, writeToken);
      } else {
        if (outcome.kind !== "committed") settleServerUndoWrite(stackEntry, null);
        landQueuedReviewWrite(pr, entry, outcome, identities, {
          again: () =>
            queueCheck(pr, getSessionFor(pr) ?? cached, scope, verdicts, request, landed),
          refused: markFailed,
        });
      }
    },
  }).then((outcome) => {
    // Offered again by its toast: not a failure.
    if (outcome.kind === "refused" && !offeredAgain(outcome)) throw new Error(outcome.reason);
  });
};

const setReviewedFor = (
  pr: PrLocated,
  path: string,
  reviewed: boolean,
  // `asked` is null for what no panel was asked for: a stop that is on none, or several at once.
  // `beforeSend` can throw `NotSentError`: a write can wait for others.
  {
    advance,
    asked,
    beforeSend,
  }: { advance: boolean; asked: AskedAt | null; beforeSend?: (() => void) | undefined },
): Promise<void> => {
  const before = orderedVisible().map((file) => file.path);
  const syncStatusUrl = prUrl(pr, "/sync-status");
  const cached = getSessionFor(pr);
  if (!cached) {
    toast(REVIEW_NOT_READY_TOAST);
    return Promise.resolve();
  }
  const scope = currentCommit();
  const mode = modeOf(useUi.getState());
  // Whether the answer, rather than the click, may advance (spec §3.4).
  let advanceOnAnswer = false;

  const { base, head } = scopeRevs(cached, scope);
  const noteMarked =
    reviewed && base !== null && asked !== null && asked.stop === undefined
      ? offerSameEdits(pr, { scope, path, lines: null, revs: { left: base, right: head }, mode })
      : undefined;

  // Every check is sent: whether it has anything to write is the server's
  // to decide, and its answer names what a standing entry still blocks
  // (pending-optimism spec §3).
  const written = queueCheck(
    pr,
    cached,
    scope,
    new Map([[path, reviewed]]),
    (expectedHead, operation) => {
      beforeSend?.();
      return post<ReviewedResult>(
        withOperation(prUrl(pr, "/reviewed"), operation),
        {
          path,
          commit: scope,
          reviewed,
          expectedHead,
          mode,
        },
        operation.binding,
      );
    },
    (result, writeToken) => {
      landedReviewed(pr, path, reviewed, result, asked, syncStatusUrl, writeToken);
      noteMarked?.(result);
      // A check the optimism kept unchecked advances once its answer
      // reviews the file with nothing left blocked (a rename or mode item it
      // cleared), while the reviewer is still on it.
      if (
        advanceOnAnswer &&
        result.blocked.length === 0 &&
        isActive(pr) &&
        useUi.getState().path === path &&
        fileEntry(path)?.reviewed === true
      ) {
        advancePast(path, before);
      }
    },
  ).catch((err: unknown) => {
    failureToast("Mark failed", err);
    throw err;
  });

  // Auto-advance moves the ACTIVE tab's selection immediately — in folder
  // view the advance stays inside the document (selectFile then scrolls to
  // the next section) — but only off a file the check reads reviewed: one a
  // standing entry keeps unchecked stays selected, and its answer opens the
  // panel on it (spec §3.4).
  const nowReviewed =
    filesInScope(getSessionFor(pr) ?? cached, scope).find((entry) => entry.path === path)
      ?.reviewed === true;
  if (advance && reviewed && nowReviewed && isActive(pr)) advancePast(path, before);
  advanceOnAnswer = advance && reviewed && !nowReviewed;
  return written;
};

/**
 * Moves the selection to the next unreviewed file after `path` in the
 * click-time order `before` — within the open folder in folder view, where
 * selectFile then scrolls to that section.
 */
const advancePast = (path: string, before: readonly string[]): void => {
  const { dir } = useUi.getState();
  const remainingAll = orderedVisible();
  const remaining = dir === null ? remainingAll : filesUnderDir(remainingAll, dir);
  const next =
    remaining.find(
      (entry) => !entry.reviewed && before.indexOf(entry.path) > before.indexOf(path),
    ) ?? remaining.find((entry) => !entry.reviewed);
  if (next) selectFile(next.path);
};

/** What standing changed-since entry `path` still has, in words ("2 lines changed since your review"). */
const standingDetail = (summary: ReviewSummary, path: string): string => {
  const entry = summary.changedSinceReview.find((e) => e.headPath === path);
  const isRename = Boolean(entry?.renamedFrom);
  const isMode = !isRename && Boolean(entry?.modeFrom);
  const lines = entry?.lines ?? 0;
  if (lines > 0 && isRename) {
    return `${plural(lines, "line", "lines")} and a rename changed since your review`;
  }
  if (lines > 0 && isMode) {
    return `${plural(lines, "line", "lines")} and a mode change changed since your review`;
  }
  if (isRename) return "renamed since your review";
  if (isMode) return "mode changed since your review";
  return `${plural(lines, "line", "lines")} changed since your review`;
};

/** `marked`, naming the removed lines a check covered: All changes does not show them. */
const withRemovedLines = (marked: string, removedLines: number): string =>
  removedLines > 0
    ? `${marked}, including ${plural(removedLines, "removed line", "removed lines")}`
    : marked;

/**
 * What a check's answer tells the reviewer (pending-optimism spec §3.3).
 * When a standing entry still blocks files it checked, the toast says what
 * is left: in All changes the panel opens on them and the toast offers
 * Undo; elsewhere its Show opens it there. A check that wrote nothing
 * offers no Undo. What was `asked` in a stop keeps its Undo wherever the reader went since, and the
 * panel opens only where they were: from another place it would mark what is not of that stop.
 */
const landedCheck = (
  pr: PrLocated,
  marked: string,
  remainder: string,
  blocked: readonly string[],
  transactionId: string,
  asked: AskedAt | null,
  undoInfo?: OfferedUndoInfo,
): void => {
  if (blocked.length === 0) {
    offerUndo(pr, marked, transactionId, undoInfo);
    return;
  }
  const text = transactionId === "" ? remainder : `${marked}; ${remainder}`;
  const isInAll = useUi.getState().scope === "head";
  if (isActive(pr) && (isInAll || asked === null || asked.stop !== undefined)) {
    offerUndo(pr, text, transactionId, undoInfo);
    if (isInAll && asked !== null && isStillAt(useUi.getState(), asked)) {
      openSinceNotice(blocked, asked);
    }
    return;
  }
  toast(text, {
    label: "Show",
    run: () => {
      if (!isActive(pr)) return;
      if (useUi.getState().scope !== "head") switchScope("head");
      openSinceNotice(blocked);
    },
  });
};

/** What one file check's answer tells the reviewer once it has been applied. */
const landedReviewed = (
  pr: PrLocated,
  path: string,
  reviewed: boolean,
  result: ReviewedResult,
  asked: AskedAt | null,
  syncStatusUrl: string,
  writeToken?: number,
): void => {
  const undoInfo: OfferedUndoInfo = {
    at: result.at,
    committed: result.committed,
    identities: result.identities,
    before: result.before,
    token: writeToken,
  };
  if (reviewed) {
    const blocked = result.blocked;
    const remainder = blocked[0] === undefined ? "" : standingDetail(result.summary, blocked[0]);
    landedCheck(
      pr,
      withRemovedLines("Marked reviewed", result.removedLines),
      remainder,
      blocked,
      result.transactionId,
      asked,
      undoInfo,
    );
  } else {
    offerUndo(pr, "Marked unreviewed", result.transactionId, undoInfo);
  }
  if (result.headChanged) checkSyncStatus(syncStatusUrl, [path]);
};

export interface OfferedUndoInfo {
  at?: number;
  committed?: number;
  identities?: Record<string, string>;
  before?: readonly FileViewUpdate[];
  token?: number;
}

/**
 * Withdraws `pr`'s Undo toast, if one is still up — or, given
 * `transactionId` / `maxToken`, only when matching (a late answer for an
 * older write or Undo must not take down a newer one).
 */
const withdrawUndo = (pr: PrLocated, transactionId?: string, maxToken?: number): void => {
  withdrawOfferedUndo(pr.locator, { transactionId, maxToken });
};

onNewCarryOver((pr, _before, _after, readToken) => {
  clearServerUndosOnCarryOver(pr.locator, readToken);
});

onTabClose((closedPr) => {
  clearPrUndos(closedPr.locator);
});

export const bumpReviewWriteGenForTests = (): number => bumpUndoIntentToken();

/** What every successful review write does first: newer than any range answer in flight, and the end of the previous write's Undo. */
const reviewWriteLanded = (pr: PrLocated, maxToken?: number): void => {
  withdrawUndo(pr, undefined, maxToken);
};

/** Toasts `text` with an Undo of `transactionId` (none when the write recorded no transaction). */
export const offerUndo = (
  pr: PrLocated,
  text: string,
  transactionId: string,
  info?: OfferedUndoInfo,
): void => {
  if (transactionId === "") {
    toast(text);
    return;
  }
  const token = info?.token ?? getUndoIntentToken();
  offerServerUndoToast({
    prKey: pr.locator,
    text,
    transactionId,
    token,
    info,
    onUndo: () => void undoLastReview(transactionId, pr),
  });
};

/**
 * Adopts a refetched session after a review write that touched too much to
 * patch: every view keeps what it shows and is refetched in place, so no
 * file list blanks (`adoptServerSession`).
 */

/**
 * The server rewrote `pr`'s review records outside any request of ours (a
 * carry-over across a rebase, rebase carry-over spec §4.6). That rewrite
 * cleared the PR's undo stack, so the Undo on screen goes, and every marks
 * view and the session are re-read.
 */
export const reviewRecordsUpdated = async (pr: PrLocated): Promise<void> => {
  const cached = queryClient.getQueryData(sessionQuery(pr).queryKey);
  if (!cached) return;
  clearServerUndosOnCarryOver(pr.locator);
  needAll(pr, "fresh");
};

/**
 * After the event stream reconnects: a carry-over may have been announced
 * while it was down. Raises fresh needs for the session.
 */
export const recheckReviewRecords = async (pr: PrLocated): Promise<void> => {
  needAll(pr, "fresh");
};

const canInstantUndo = (
  pr: PrLocated,
  offered: ReturnType<typeof getOfferedServerUndo<OfferedUndoInfo>>,
  transactionId?: string,
): boolean => {
  if (!offered || offered.prKey !== pr.locator) {
    return false;
  }
  if (transactionId !== undefined && offered.transactionId !== transactionId) {
    return false;
  }
  const { at, committed, before, identities } = offered.info ?? {};
  if (
    at === undefined ||
    committed === undefined ||
    before === undefined ||
    before.length === 0 ||
    at !== committed ||
    !identities
  ) {
    return false;
  }
  if (busy(pr)) {
    return false;
  }
  const pending = pendingFor(pr);
  const hasLayerAboveAt = pending.some((l) => l.ack !== undefined && l.ack.at > at);
  if (hasLayerAboveAt) {
    return false;
  }

  const rowsMap = normalizeRows(before);
  if (!rowsMap) {
    return false;
  }
  const session = queryClient.getQueryData(sessionQuery(pr).queryKey);

  for (const scope of rowsMap.keys()) {
    if (scope === "head") {
      if (!session) return false;
      const headRev = session.stamp?.revision ?? 0;
      if (headRev > at) return false;
      const headId = session.identities?.head ?? "head";
      if (identities["head"] !== undefined && identities["head"] !== headId) return false;
    } else if (sessionHasCommit(session, scope)) {
      if (!session) return false;
      const commitRev = session.stamp?.revision ?? 0;
      if (commitRev > at) return false;
      const commitId = session.identities?.commits?.[scope] ?? scope;
      if (identities[scope] !== undefined && identities[scope] !== commitId) return false;
    } else {
      const snapshotId = session?.snapshotId ?? "unbound";
      const ws = session?.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
      const rangeView = queryClient.getQueryData(
        rangeViewQuery(pr, snapshotId, scope, ws).queryKey,
      );
      if (!rangeView) return false;
      const rangeRev = rangeView.stamp?.revision ?? 0;
      if (rangeRev > at) return false;
      const rangeId = rangeView.identity ?? scope;
      if (identities[scope] !== undefined && identities[scope] !== rangeId) return false;
    }
  }

  return true;
};

const getUndoTopState = (pr: PrLocated) => {
  const session = queryClient.getQueryData(sessionQuery(pr).queryKey);
  const sessionEpoch = session?.stamp?.epoch ?? 1;
  const currentEpoch = epochOf(pr) || sessionEpoch;
  const sessionRev = session?.stamp?.revision ?? 0;

  const pending = pendingFor(pr);
  const ackedLayers = pending.filter(
    (item): item is PendingReview & { ack: NonNullable<PendingReview["ack"]> } =>
      item.ack !== undefined && item.ack.epoch === currentEpoch,
  );

  let undoTopNeed = 0;
  for (const layer of ackedLayers) {
    if (layer.ack.undoTop === undefined) {
      if (layer.ack.at > undoTopNeed) {
        undoTopNeed = layer.ack.at;
      }
    }
  }

  let undoTopAt = sessionEpoch === currentEpoch ? sessionRev : 0;
  for (const layer of ackedLayers) {
    if (layer.ack.undoTop !== undefined && layer.ack.at > undoTopAt) {
      undoTopAt = layer.ack.at;
    }
  }

  return {
    undoTopAt,
    undoTopNeed,
    epochMatches: sessionEpoch === currentEpoch,
  };
};

const waitForUndoTop = (pr: PrLocated, intent: PendingReview): Promise<boolean> => {
  const isTabOpen = useUi.getState().tabs.some((t) => t.locator === pr.locator);
  if (!isTabOpen) {
    removePending(pr, intent);
    toast("Undo cancelled");
    setWaitingForServer(pr, false);
    return Promise.resolve(false);
  }

  const check = (): boolean => {
    const { undoTopAt, undoTopNeed, epochMatches } = getUndoTopState(pr);
    return undoTopAt >= undoTopNeed && epochMatches;
  };

  if (check()) {
    setWaitingForServer(pr, false);
    return Promise.resolve(true);
  }

  setWaitingForServer(pr, true);
  const { undoTopNeed } = getUndoTopState(pr);
  if (undoTopNeed > 0) {
    need(pr, { kind: "session" }, undoTopNeed);
  }

  return new Promise<boolean>((resolve) => {
    function cleanup(): void {
      unsubQuery();
      unsubPending();
      unsubTabClose();
    }

    const onEvent = () => {
      const { undoTopNeed: currentNeed } = getUndoTopState(pr);
      if (currentNeed > 0) {
        need(pr, { kind: "session" }, currentNeed);
      }
      if (check()) {
        cleanup();
        setWaitingForServer(pr, false);
        resolve(true);
      }
    };

    const unsubQuery = queryClient.getQueryCache().subscribe((event) => {
      const qKey = event.query.queryKey;
      if (isArea(qKey, "session") && keyPr(qKey) === queryPrKey(pr)) {
        onEvent();
      }
    });

    const unsubPending = subscribePending(() => {
      onEvent();
    });

    const unsubTabClose = onTabClose((closedPr) => {
      if (closedPr.locator === pr.locator) {
        cleanup();
        removePending(pr, intent);
        toast("Undo cancelled");
        setWaitingForServer(pr, false);
        resolve(false);
      }
    });
  });
};

/**
 * Undoes `pr`'s newest undoable action — whether a client/GitHub mutation on
 * the unified per-PR stack (such as resolving a thread) or a server review
 * transaction (`/review/undo`, either `transactionId` from a toast or resolved
 * from `undoTop` for keyboard Undo `u`).
 */
export const undoLastReview = async (
  transactionId?: string,
  // An Undo names the PR its write went to, which the server had described.
  ref?: PrLocated,
): Promise<void> => {
  const pr = ref === undefined ? activePr() : writableTarget(ref);
  const key = pr.locator;
  const currentServerOffered = getOfferedServerUndo<OfferedUndoInfo>(key, transactionId);

  let poppedServer: ReturnType<typeof removeServerUndoFromStack>;
  if (transactionId === undefined) {
    const popped = popNextUndo(key);
    if (popped?.kind === "client") {
      await popped.run();
      return;
    }
    poppedServer = popped;
  } else {
    poppedServer = removeServerUndoFromStack(key, transactionId);
  }

  const cached = getSessionFor(pr);
  if (!cached) return;

  const myToken = bumpUndoIntentToken();
  const superseded = (): boolean => getUndoIntentToken() > myToken;

  const beforeRows = currentServerOffered?.info?.before;
  const targetTransactionId =
    transactionId ??
    (canInstantUndo(pr, currentServerOffered) ? currentServerOffered?.transactionId : undefined);
  const isInstant = canInstantUndo(pr, currentServerOffered, targetTransactionId);

  if (targetTransactionId !== undefined) {
    withdrawUndo(pr, targetTransactionId);
  }

  const intent: PendingReview = {
    scope: "head",
    revs: scopeRevs(cached, "head"),
    headRevs: scopeRevs(cached, "head"),
    change: isInstant && beforeRows ? { kind: "restore", rows: beforeRows } : { kind: "undo" },
    seq: nextPendingSeq(),
    requestedPin: getNormalizedPin(pr),
  };

  addPending(pr, intent);

  await enqueue<UndoResult>(pr, {
    intent,
    send: async (operation) => {
      let targetId = targetTransactionId;
      if (targetId === undefined) {
        const ok = await waitForUndoTop(pr, intent);
        if (!ok) {
          throw new ApiError("Undo cancelled", 400, "cancelled");
        }
        const composed = getSessionFor(pr);
        const top = composed?.undoTop;
        if (top) {
          targetId = top.id;
        }
      }
      return post<UndoResult>(
        withOperation(prUrl(pr, "/review/undo"), operation),
        targetId !== undefined
          ? { transactionId: targetId, mode: modeOf(useUi.getState()) }
          : { mode: modeOf(useUi.getState()) },
        operation.binding,
      );
    },
    landed: (out) => {
      const quiet = superseded();

      if (out.kind === "answered") {
        const answer = out.answer;
        if (!checkFamilyBSnapshot(pr, intent, answer.snapshotId)) return;
        if (!answer.undone) {
          removePending(pr, intent);
          if (!quiet) {
            toast(
              answer.reason === "empty"
                ? "Nothing to undo"
                : "Can't undo: the review changed since",
            );
          }
          if (answer.reason === "notTop") {
            needAll(pr, "fresh");
          }
          return;
        }
        if (targetTransactionId !== undefined) {
          withdrawUndo(pr, targetTransactionId);
        } else if (!quiet) {
          withdrawUndo(pr, undefined, myToken);
        }
        const currentRev = cached.stamp?.revision ?? 0;
        const currentEpoch = cached.stamp?.epoch ?? 1;
        const at = typeof answer.at === "number" ? answer.at : currentRev + 1;
        const epoch = typeof answer.epoch === "number" ? answer.epoch : currentEpoch;
        acknowledge(pr, intent, {
          at,
          epoch,
          identities: answer.identities ?? captureIdentities(cached, "head"),
          rows: answer.views,
          summary: answer.summary,
          undoTop: answer.undoTop ?? null,
        });
        if (epoch !== epochOf(pr)) {
          needAll(pr, "fresh");
        } else {
          needAll(pr, at);
        }
        if (!quiet) {
          toast(`Undone: ${answer.label ?? "last review action"}`);
          if (answer.location) {
            jumpToUndoLocation(pr, answer.location);
          }
        }
      } else {
        landQueuedReviewWrite(pr, intent, out, captureIdentities(cached, "head"), {
          // An Undo with no transaction of its own would undo whatever is on top now: it is
          // offered again only when it names its transaction.
          ...(targetTransactionId === undefined
            ? {}
            : { again: () => undoLastReview(targetTransactionId, pr) }),
          quiet,
          refused: ({ reason }) => {
            if (quiet || reason === "Undo cancelled") return;
            if (targetTransactionId === undefined) {
              if (poppedServer) restoreServerUndoEntry(poppedServer);
              failureToast("Undo failed", reason);
            } else {
              offerUndo(pr, failureText("Undo failed", reason), targetTransactionId, {
                token: myToken,
              });
            }
          },
        });
      }
    },
  });
};

/**
 * Toggles one file's reviewed verdict. Applies optimistically at once; the
 * write queues per-PR in click order (`marksWriteKey`).
 */
export const setReviewed = (
  path: string,
  reviewed: boolean,
  {
    advance = false,
    panelId,
    isAsSeen = false,
  }: {
    advance?: boolean;
    panelId?: string | undefined;
    /** Only while a check closes nothing that was not open when it was asked for. */
    isAsSeen?: boolean;
  } = {},
): Promise<void> => {
  flushActiveDrafts();
  const pr = activePr();
  return setReviewedFor(pr, path, reviewed, {
    advance,
    asked: askedNow(panelId),
    beforeSend: isAsSeen && reviewed ? closingOnly(pr, [path]) : undefined,
  });
};

/**
 * To be run right before a check of `paths` is sent, which is asked for now. A check closes all that
 * is open in a file by then, so it is not sent when more is than was there to be seen.
 */
const closingOnly = (pr: PrLocated, paths: readonly string[]): (() => void) => {
  const { scope } = useUi.getState();
  const isOpenNow = (path: string): boolean => isStillOpenIn(getSessionFor(pr), path, scope);
  const seen = closingOf(getSessionFor(pr), scope, paths);
  const open = new Set(paths.filter(isOpenNow));
  return () => {
    const now = closingOf(getSessionFor(pr), scope, paths);
    if (!isAmong(now, seen) || paths.some((path) => !open.has(path) && isOpenNow(path))) {
      throw new NotSentError("Something else is still open there now. Look at it first");
    }
  };
};

/** Files of stops, by the stop each is in. */
export interface StopFiles {
  readonly stop: WalkStop;
  readonly paths: readonly string[];
}

/** Whether `path` changed in more than its lines, or in none: only a check of the file marks that. */
export const isLinelessIn = ({ files }: WalkStop, path: string): boolean =>
  files.some((file) => file.path === path && file.isLineless === true);

/**
 * Whether a check of the file at `path` covers what the stops `its` have of it and nothing else: no
 * lines of another stop, and nothing that is still open since the last review.
 */
const isWholeIn = (
  { walk }: Pick<ShownStop, "walk">,
  path: string,
  its: readonly WalkStop[],
  isOpen: boolean,
): boolean => {
  const owners = stopsOf(walk).flatMap((stop) => {
    const file = stop.files.find((one) => one.path === path);
    return file === undefined ? [] : [{ stop, file }];
  });
  const ofLines = owners.filter(({ file }) => file.open === undefined);
  if (!ofLines.every(({ stop }) => its.some(({ id }) => id === stop.id))) return false;
  // One that changed without lines can only be checked.
  return (
    ofLines.some(({ file }) => file.isLineless === true) ||
    (!isOpen && ofLines.length === owners.length)
  );
};

/** Whether each file of `items` that a panel has on its page is there with its own rows. */
export const hasRowsOf = (
  at: Pick<ShownStop, "walk" | "ws">,
  items: readonly StopFiles[],
): boolean =>
  useUi
    .getState()
    .panels.panels.every(({ id, stop: shown }) =>
      items.every(
        ({ stop, paths }) =>
          !isSameStopRef(refOf(at.walk, stop), shown) ||
          paths.every((path) => isShowingRowsOf({ ...at, stop }, path, id)),
      ),
    );

/** Says why nothing was marked: what is on the page is not all of it. */
export const sayNotOnPage = (): void => toast("Not marked: these lines are not on the page yet");

/**
 * Marks (or unmarks) the lines that `items` have, all in one write that one undo takes back. A file
 * whose lines are all among them is checked as a file: its name and its mode are reviewed with it.
 * But not one with something open since the last review: a check would close that too, unseen. One
 * that changed without lines can only be checked, so it has to be named in `withOpen` then.
 * False, with nothing written, when `at` is not what is shown any more, or not yet: where a panel
 * shows a stop of `items`, the rows there have to be its own. `what` names it all, for the notice.
 */
export const setStopFilesReviewed = (
  at: Pick<ShownStop, "walk" | "ws">,
  items: readonly StopFiles[],
  reviewed: boolean,
  {
    what,
    withOpen = [],
    panelId,
  }: { what: string; withOpen?: readonly string[] | undefined; panelId?: string | undefined },
): boolean => {
  if (!isStopStillShown(at)) return false;
  if (!hasRowsOf(at, items)) {
    sayNotOnPage();
    return false;
  }
  const pr = activePr();
  const { scope } = useUi.getState();
  const session = getSessionFor(pr);
  const byPath = new Map<string, WalkStop[]>();
  for (const { stop, paths } of items) {
    for (const path of paths) {
      if (stopFile({ walk: at.walk, stop }, path) === null) continue;
      byPath.set(path, [...(byPath.get(path) ?? []), stop]);
    }
  }
  const whole: string[] = [];
  const changes: MarkChange[] = [];
  for (const [path, stops] of byPath) {
    const lines = stops.flatMap((stop) => stopMarks({ walk: at.walk, stop }, path, reviewed));
    const isLineless = stops.some((stop) => isLinelessIn(stop, path));
    const isOpen = isStillOpenIn(session, path, scope);
    if (reviewed && isLineless && isOpen && !withOpen.includes(path)) return false;
    // Taken back line by line, the lines show it at once; without lines there is only the check.
    const isAsFile = reviewed || lines.length === 0 || isLineless;
    if (isAsFile && isWholeIn(at, path, stops, isOpen)) whole.push(path);
    else changes.push(...lines);
  }
  const [only] = whole;
  if (changes.length === 0 && only === undefined) return false;
  const beforeSend = reviewed && only !== undefined ? closingOnly(pr, whole) : undefined;
  flushActiveDrafts();
  const here = askedNow(panelId);
  // Of a stop that is not there, or of several: nothing opens by itself for it.
  const asked = items.every(({ stop }) => isSameStopRef(refOf(at.walk, stop), here.stop))
    ? here
    : null;
  const written =
    changes.length > 0
      ? batchSetMarks(changes, {
          expectedBase: at.walk.revs.left,
          expectedHead: at.walk.revs.right,
          mode: at.ws,
          files: whole.map((path) => ({ path, reviewed })),
          beforeSend,
          accepted: ({ transactionId }, showUndo) => {
            if (transactionId === "") return;
            showUndo(`Marked ${what} ${reviewed ? "reviewed" : "unreviewed"}`);
          },
        }).catch((error: unknown) => failureToast("Mark failed", error))
      : whole.length === 1 && only !== undefined
        ? setReviewedFor(pr, only, reviewed, { advance: false, asked, beforeSend })
        : bulkSetReviewedFor(pr, whole, reviewed, asked, beforeSend);
  // A mark that fails says so itself.
  written.catch(() => {});
  return true;
};

/** The changed lines of `group` as its page reads them; undefined while they are not there. */
export const openDiffNow = ({ since, viewPath }: SinceGroup): DiffResponse | undefined => {
  const { pr } = useUi.getState();
  const session = pr === null ? undefined : getSessionFor(pr);
  if (pr === null || session === undefined || viewPath === null) return undefined;
  const { queryKey } = diffSnippetQuery(pr, session.snapshotId ?? "unbound", since, viewPath);
  return readyDiff(queryClient.getQueryData(queryKey), session);
};

/**
 * Marks the lines of `group` that are open since the last review, or those of them in `hunk`: these
 * and none beside them, and nothing while they are not on the page.
 */
export const markOpenLines = async (group: SinceGroup, hunk?: DiffHunk): Promise<void> => {
  const diff = openDiffNow(group);
  const { viewPath } = group;
  if (diff === undefined || viewPath === null) return;
  const file = fileOfGroup(diff, group);
  const changes = openChanges(
    file?.path ?? file?.oldPath ?? viewPath,
    hunk === undefined ? (file?.hunks ?? []) : [hunk],
    group.viewRows,
  );
  await writeOpenLines(group.since, changes, diff.revs);
};

/**
 * Marks `rows`, lines of `group` that are gone from their old place, reviewed: those alone, for they
 * are what a comparison with the new place at `head` shows.
 */
export const markOldPlaceReviewed = async (
  group: SinceGroup,
  rows: SinceGroup["viewRows"],
  head: string,
): Promise<void> => {
  const { pr } = useUi.getState();
  const session = pr === null ? undefined : getSessionFor(pr);
  const { since, viewPath } = group;
  if (pr === null || session === undefined || viewPath === null) return;
  const query = diffSnippetQuery(pr, session.snapshotId ?? "unbound", since, viewPath);
  const gesture = beginWriteGesture(pr);
  let diff: DiffResponse;
  let binding: WriteBinding;
  try {
    diff = await queryClient.fetchQuery({ ...query, staleTime: Infinity });
    binding = await gesture;
  } catch (error) {
    failureToast("Mark failed", error);
    return;
  }
  // The write goes to the PR on screen, as who it acts as: by now that can be another one.
  if (!isActive(pr) || !binding.current()) {
    toast("Nothing was marked: you switched change or account meanwhile");
    return;
  }
  const file = fileOfGroup(diff, group);
  const changes = openChanges(file?.path ?? file?.oldPath ?? viewPath, file?.hunks ?? [], rows);
  await writeOpenLines(since, changes, { left: diff.revs.left, right: head });
};

const writeOpenLines = async (
  scope: string,
  changes: MarkChange[],
  revs: DiffResponse["revs"],
): Promise<void> => {
  if (changes.length === 0) {
    toast("Couldn't find these lines any more");
    return;
  }
  try {
    await batchSetMarks(changes, {
      scope,
      expectedBase: revs.left,
      expectedHead: revs.right,
      // The lines of a group are shown whole, whatever the setting is (`diffSnippetQuery`).
      linesMode: "shown",
      accepted: ({ transactionId }, showUndo) => {
        if (transactionId !== "") showUndo("Marked reviewed");
      },
    });
  } catch (error) {
    failureToast("Mark failed", error);
  }
};

/** Marks `next` of what is open since the last review in the file a walkthrough calls `path`. */
export const markOpen = async (
  path: string,
  next: Extract<OpenNext, { kind: "check" | "one" }>,
): Promise<void> => {
  const pr = activePr();
  const beforeSend = closingOnly(pr, [path]);
  flushActiveDrafts();
  if (next.kind === "check") {
    // The page is about what is open: no notice has more of it.
    await setReviewedFor(pr, path, true, { advance: false, asked: null, beforeSend }).catch(
      () => {},
    );
  } else if (next.item.kind === "name") await markRenameReviewed(next.item.headPath);
  else await markOpenLines(next.item.group);
};

/**
 * The file row menu's Reset review here: one write that unmarks every changed
 * line of the file in the current view. In stage 1 that is exactly an uncheck.
 */
export const resetFileReview = (path: string): Promise<void> => setReviewed(path, false);

export const toggleReviewed = (): void => {
  if (isWalking()) {
    markStep();
    return;
  }
  const { path } = useUi.getState();
  if (!path) return;
  const file = fileEntry(path);
  if (!file || !countsForReview(file)) return;
  void setReviewed(path, !file.reviewed, { advance: true });
};

/**
 * Marks (or unmarks) an explicit list of paths as reviewed in one request —
 * the shared plumbing behind both "mark all in scope" and "mark this folder
 * viewed": one `/reviewed/bulk` POST applied as one server write.
 * Applies changes optimistically, and replaces with the server response.
 * Either direction offers Undo.
 */
const bulkSetReviewedFor = (
  pr: PrLocated,
  paths: string[],
  reviewed: boolean,
  asked: AskedAt | null = askedNow(),
  beforeSend?: () => void,
): Promise<void> => {
  const syncStatusUrl = prUrl(pr, "/sync-status");
  const cached = getSessionFor(pr);
  if (!cached) {
    toast(REVIEW_NOT_READY_TOAST);
    return Promise.resolve();
  }
  const scope = currentCommit();
  const mode = modeOf(useUi.getState());
  return queueCheck(
    pr,
    cached,
    scope,
    new Map(paths.map((path) => [path, reviewed])),
    (expectedHead, operation) => {
      beforeSend?.();
      return post<ReviewedBulkResult>(
        withOperation(prUrl(pr, "/reviewed/bulk"), operation),
        {
          paths,
          commit: scope,
          reviewed,
          expectedHead,
          mode,
        },
        operation.binding,
      );
    },
    (result, writeToken) => {
      const undoInfo: OfferedUndoInfo = {
        at: result.at,
        committed: result.committed,
        identities: result.identities,
        before: result.before,
        token: writeToken,
      };
      const files = `${paths.length} ${paths.length === 1 ? "file" : "files"}`;
      if (reviewed) {
        // A blocked file may still have had lines written, so the toast
        // counts every file it marked and says how many are still blocked.
        const blockedCount = result.blocked.length;
        landedCheck(
          pr,
          withRemovedLines(`Marked ${files} reviewed`, result.removedLines),
          result.transactionId === ""
            ? `${plural(blockedCount, "file", "files")} changed since your review`
            : `${blockedCount} of them still changed since your review`,
          result.blocked,
          result.transactionId,
          asked,
          undoInfo,
        );
      } else {
        offerUndo(pr, `Marked ${files} unreviewed`, result.transactionId, undoInfo);
      }
      checkSyncStatus(syncStatusUrl, result.syncPaths);
    },
  ).catch((err: unknown) => {
    failureToast("Mark failed", err);
    throw err;
  });
};

/**
 * Bulk review writes apply optimistically at once and queue on the PR's
 * review-write queue (`marksWriteKey`) in click order, with nothing disabled.
 */
export const bulkSetReviewed = (paths: string[], reviewed: boolean): Promise<void> => {
  if (paths.length === 0) return Promise.resolve();
  return bulkSetReviewedFor(activePr(), paths, reviewed);
};

/* ------------------------------------------------------- native comments */

/**
 * Posts a new (possibly multi-line) comment. `mode` mirrors GitHub's own
 * composer choice — "review" (the default) joins the pending review, created
 * on first use; "single" posts immediately as its own one-comment review
 * (GitHub's "Add single comment" — only while no review is pending, see
 * `commentModes`). Every
 * mutation here gets the whole refetched review payload back, so the cache
 * stays GitHub-true.
 */
const temporaryComment = (
  body: string,
  target: Extract<ReviewEdit, { kind: "temporary" }>["target"],
): ReviewEdit => ({
  kind: "temporary",
  id: `temporary-review:${crypto.randomUUID()}`,
  body,
  createdAt: new Date().toISOString(),
  target,
});

/** A failed comment whose text is still in the form it was sent from: the reason, and no "Show". */
const failedWithoutShow = (error: unknown): CommentOutcome => {
  failureToast("Comment failed", error);
  return { posted: false, reason: failureText("Comment failed", error) };
};

const addCommentTo = async (
  pr: PrTab,
  path: string | null,
  {
    side,
    line,
    startLine,
    startSide,
    body,
    mode = "review",
    commit,
    scope = "head",
    target,
    gesture,
    ownsText = false,
  }: {
    side: Side;
    line: number;
    startLine?: number;
    startSide?: Side;
    body: string;
    mode?: CommentMode;
    /** The binding of the gesture it posts for, captured at its click. */
    gesture?: GestureStart;
    /** An earlier PR commit to anchor at — see `CommentAnchor.commit`. */
    commit?: string;
    scope?: string;
    /** As `addCommentAt`'s. */
    ownsText?: boolean;
    /** The composer's original target in the active scope (which may differ from head anchor). */
    target?: {
      path?: string | null;
      side: Side;
      line: number;
      startLine?: number;
      startSide?: Side;
      rightStartLine?: number;
      revs?: DraftRevs;
      leftEndLine?: number;
      draftKey?: string;
    };
  },
): Promise<CommentOutcome> => {
  const targetKey = composerDraftKey(target ?? { path, side, line, startLine, startSide });
  try {
    const review = await mutateReview(
      pr,
      (operation) =>
        post<ReviewPayload>(
          withOperation(prUrl(pr, "/review/comments"), operation),
          {
            path,
            side,
            line,
            ...(startLine === undefined ? {} : { startLine, startSide: startSide ?? side }),
            body,
            mode,
            ...(commit === undefined ? {} : { commit }),
          },
          operation.binding,
        ),
      undefined,
      undefined,
      temporaryComment(body, {
        type: "thread",
        path: path ?? "",
        side,
        line,
        startLine: startLine ?? null,
        commit: commit ?? null,
        pending: mode !== "single",
      }),
      gesture,
    );
    const closes = !ownsText && settleComposer(pr, targetKey, body);
    if (!ownsText) dismissToastFor(targetKey);
    // Accepted into the server's offline outbox rather than posted: it
    // renders with the pending-sync chip and syncs on reconnect — say so.
    if (review.receipt?.queued === true) toast(SAVED_OFFLINE_TOAST);
    else if (mode === "single") toast("Comment posted");
    return { posted: true, closes };
  } catch (error) {
    if (ownsText) return failedWithoutShow(error);
    const failedPath = target ? (target.path ?? "") : (path ?? "");
    const failedSide = target ? target.side : side;
    const failedLine = target ? target.line : line;
    const failedStartLine = target ? target.startLine : startLine;
    const failedStartSide = target ? target.startSide : startSide;
    const failedRightStartLine = target?.rightStartLine;
    failureToast("Comment failed", error, {
      label: "Show",
      key: targetKey,
      run: () =>
        void jumpToFailedLineComment(
          pr,
          scope,
          failedPath,
          failedSide,
          failedLine,
          failedStartLine,
          failedStartSide,
          failedRightStartLine,
          target?.draftKey,
          target?.revs,
          target?.leftEndLine,
        ),
    });
    return { posted: false, reason: failureText("Comment failed", error) };
  }
};

/**
 * Whether a composer's comment (a line or file comment, a reply) went up — and, when it didn't (a
 * refusal, or a failed post), why, so the composer can keep the draft and say so where the text
 * is rather than only in a passing toast. Posted, `closes` says whether the composer it was
 * written in closes (`settleSentDraft`).
 */
export type CommentOutcome = { posted: true; closes: boolean } | { posted: false; reason: string };

/** Refuses a post before it is sent: the toast, and the outcome the composer keeps the draft on. */
const refuse = (reason: string): Promise<Extract<CommentOutcome, { posted: false }>> => {
  toast(reason);
  return Promise.resolve({ posted: false, reason });
};

/**
 * Posts at the PR head's own line numbers, exactly as given: it maps nothing. A line read
 * anywhere else (another scope, rows from before a push) goes through `addCommentAt`.
 *
 * Deliberately NOT optimistic: the server assigns the comment's id and url,
 * and a synthetic pending entry is the offline outbox layer's job, not this
 * one's. In-flight feedback (a disabled, "Adding…" submit button) is the answer
 * to the double-post instead — keyed by the anchor the comment lands on, so the
 * same anchor can't take two comments from one gesture.
 *
 * The key deliberately does NOT include `mode`: the composer offers two submit
 * buttons ("Start a review" and "Add single comment") over ONE draft, and
 * clicking both in quick succession would post that same body twice — the very
 * duplicate this layer exists to stop. One comment per anchor at a time,
 * whichever button asked for it (the loser is dropped, not re-sent with the
 * other mode: an accidental second click must never silently change the
 * posting mode the user's first click chose).
 */
export const addComment = (args: {
  side: Side;
  line: number;
  startLine?: number;
  body: string;
  mode?: CommentMode;
  path?: string | null;
  /** Called by the request that ran, once it posted; never for a call that only joined it. */
  onSaved?: () => void;
}): Promise<CommentOutcome> => {
  const pr = activePr();
  // The anchor's file is the supplied target path or the ACTIVE panel's — the same value the request posts.
  const path = args.path ?? useUi.getState().path;
  return runExclusive(commentKey(pr, path ?? "", args.side, args.line), async () => {
    const outcome = await addCommentTo(pr, path, args);
    if (outcome.posted) args.onSaved?.();
    return outcome;
  });
};

/**
 * Where GitHub is told a composer target is: normally the PR head's
 * coordinates; for content that does not survive to head, an earlier PR
 * commit that has it (`commit`).
 */
export interface CommentAnchor {
  /** The file's path where the anchor is numbered: its HEAD path, or its path at `commit`. */
  path: string;
  side: Side;
  line: number;
  startLine?: number;
  startSide?: Side;
  /**
   * Set when the target's content is not in the PR's current diff: the
   * earlier PR commit to anchor at instead, as an oid or `<oid>^` (the
   * server resolves it). GitHub numbers such a comment in base...commit,
   * where content a PR commit added is a RIGHT line — so `side` is RIGHT and
   * `line` is numbered in that commit's blob (see src/commitAnchor.ts).
   */
  commit?: string;
}

export {
  BaselinePendingError,
  BASELINE_PENDING_TOAST,
  rowsAtHead,
  awaitsSinceBaseline,
  resolveCommentAnchor,
} from "./queries/commentAnchor.ts";

/** The refusal shown when a scope-local row has no line GitHub can anchor a comment at. */
export const NOT_AT_HEAD_TOAST =
  "This line isn't in the PR's current diff — comment on it from All changes";

/** Whether the viewer has a pending review open on `pr` (what "Add review comment" joins). */
const hasPendingReview = (pr: PrLocated): boolean => getReviewFor(pr)?.pending != null;

/**
 * Why posting at `anchor` in `mode` is refused, or null when it can post:
 * `NOT_AT_HEAD_TOAST` when GitHub has nowhere to anchor it, otherwise the
 * shared rules (`commentModes`) — the same ones the composer's buttons and
 * the server apply. `undefined` (not yet resolved) is judged like a head
 * anchor on one line: only the pending-review rule can refuse it yet.
 */
export const SESSION_LOADING_TOAST = "Session is still loading — try again in a moment";

export const commentRefusal = (
  anchor: CommentAnchor | null | undefined,
  mode: CommentMode,
  pendingReview: boolean,
): string | null =>
  anchor === null
    ? NOT_AT_HEAD_TOAST
    : commentModes({
        atCommit: anchor?.commit !== undefined,
        range: anchor?.startLine !== undefined,
        pendingReview,
      })[mode];

/**
 * A composer target's anchor as a query — resolved ONCE per target (and
 * session head), then read by both the composer's buttons and its submit,
 * so what the buttons promise is what gets posted. A failed line map is the
 * query's error; the submit's `fetchQuery` asks again.
 */
export { commentAnchorQuery };

/**
 * The diff composer's post: resolves `target` (a row of `file` in the ACTIVE
 * scope) to its anchor (`commentAnchorQuery` — the composer has usually
 * resolved it already) and posts there, unless `commentRefusal` says no. The
 * outcome says whether it went up and, if not, why — the composer keeps its
 * draft until it did. Single-flight on the same key `ComposerRow` reads (the
 * active panel's path and the scope-local anchor), so the resolution's await
 * is covered too. `ownsText` is for a form that keeps its text itself: the line's own draft
 * isn't its text, so a post leaves it alone, and a failure offers no "Show" (which opens it).
 */
export const addCommentAt = (
  file: Pick<DiffFile, "path" | "oldPath" | "displayPath"> | null,
  target: {
    side: Side;
    line: number;
    startLine?: number;
    startSide?: Side;
    rightStartLine?: number;
    leftEndLine?: number;
    path?: string | null;
    revs?: DraftRevs;
    draftKey?: string;
  },
  body: string,
  mode: CommentMode = "review",
  scopeOverride?: string,
  ownsText = false,
): Promise<CommentOutcome> => {
  const pr = activePr();
  const state = useUi.getState();
  const path = state.path;
  const scope = scopeOverride ?? state.scope;
  const targetPath = target.path ?? file?.displayPath ?? file?.path ?? path ?? "";
  const anchorFile = file ?? { path: targetPath, oldPath: targetPath, displayPath: targetPath };
  return runExclusive(commentKey(pr, targetPath, target.side, target.line), () => {
    // The binding it posts under is the one at the click, before any anchor is resolved.
    const gesture = beginWriteGesture(pr);
    const postAt = (anchor: CommentAnchor | null): Promise<CommentOutcome> => {
      const refusal = commentRefusal(anchor, mode, hasPendingReview(pr));
      if (refusal !== null || anchor === null) return refuse(refusal ?? NOT_AT_HEAD_TOAST);
      return addCommentTo(pr, anchor.path, {
        side: anchor.side,
        line: anchor.line,
        ...(anchor.startLine === undefined ? {} : { startLine: anchor.startLine }),
        ...(anchor.startSide === undefined ? {} : { startSide: anchor.startSide }),
        body,
        mode,
        ...(anchor.commit === undefined ? {} : { commit: anchor.commit }),
        scope,
        gesture,
        ownsText,
        target: {
          path: targetPath,
          side: target.side,
          line: target.line,
          startLine: target.startLine,
          startSide: target.startSide,
          ...(target.rightStartLine === undefined ? {} : { rightStartLine: target.rightStartLine }),
          ...(target.revs === undefined ? {} : { revs: target.revs }),
          ...(target.leftEndLine === undefined ? {} : { leftEndLine: target.leftEndLine }),
          ...(target.draftKey === undefined ? {} : { draftKey: target.draftKey }),
        },
      });
    };
    // A since scope's LEFT rows wait for its baseline (design 2026-09-24 §7):
    // posting now would number the line in a revision that isn't the one on
    // screen. The draft stays; the range view is usually already prefetched.
    if (awaitsSinceBaseline(getSessionFor(pr), scope, target.side)) {
      return refuse(BASELINE_PENDING_TOAST);
    }
    // The head scope's rows at the current head need no translation and post
    // synchronously, within the click's own tick — see `resolveCommentAnchor`.
    const session = queryClient.getQueryData(sessionQuery(pr).queryKey);
    if (rowsAtHead(session, scope, target)) {
      const anchor = resolveCommentAnchor(pr, session, scope, anchorFile, target);
      if (!(anchor instanceof Promise)) return postAt(anchor);
    }
    // A line map that fails to load is a failed post like any other.
    const currentSession = queryClient.getQueryData(sessionQuery(pr).queryKey);
    if (!currentSession) return refuse(SESSION_LOADING_TOAST);
    const snapshotId = currentSession.snapshotId ?? "unbound";
    const parsed = parseScope(scope);
    const isRangeOrSince = parsed?.kind === "since" || parsed?.kind === "range";
    const hideWhitespace = useUi.getState().hideWhitespace;
    const wsMode = currentSession.mode ?? (hideWhitespace ? "hidden" : "shown");
    const rangeView = isRangeOrSince
      ? (queryClient.getQueryData(rangeViewQuery(pr, snapshotId, scope, wsMode).queryKey) ??
        (currentSession as SessionWithRanges | undefined)?.ranges?.[scope])
      : undefined;
    if (isRangeOrSince && (!rangeView || rangeView.left === null)) {
      return refuse(BASELINE_PENDING_TOAST);
    }
    const sessionWithRange: SessionWithRanges = {
      ...currentSession,
      ranges: {
        ...(currentSession as SessionWithRanges | undefined)?.ranges,
        ...(rangeView ? { [scope]: rangeView } : {}),
      },
    };
    return queryClient
      .fetchQuery({
        ...commentAnchorQuery(pr, sessionWithRange, scope, anchorFile, target),
        staleTime: 0,
      })
      .then(postAt, (error: unknown) => {
        if (ownsText) return failedWithoutShow(error);
        failureToast("Comment failed", error, {
          label: "Show",
          key: composerDraftKey({ ...target, path: targetPath }),
          run: () =>
            void jumpToFailedLineComment(
              pr,
              scope,
              targetPath,
              target.side,
              target.line,
              target.startLine,
              target.startSide,
              target.rightStartLine,
              target.draftKey,
              target.revs,
              target.leftEndLine,
            ),
        });
        return { posted: false, reason: failureText("Comment failed", error) };
      });
  });
};

const addFileCommentTo = async (
  pr: PrTab,
  path: string,
  body: string,
  mode: CommentMode,
  draftKeyOverride: string | undefined,
  /** The path of the composer it was written in. */
  composerPath: string,
): Promise<CommentOutcome> => {
  const targetKey = draftKeyOverride ?? fileDraftKey(path);
  try {
    const review = await mutateReview(
      pr,
      (operation) =>
        post<ReviewPayload>(
          withOperation(prUrl(pr, "/review/comments"), operation),
          {
            path,
            subjectType: "FILE",
            body,
            mode,
          },
          operation.binding,
        ),
      undefined,
      undefined,
      temporaryComment(body, {
        type: "thread",
        path,
        side: "RIGHT",
        line: null,
        startLine: null,
        commit: null,
        pending: mode !== "single",
      }),
    );
    // Only the composer it was written in closes: one opened on another file since stays open.
    const closes = settleSentDraft(pr, targetKey, body, () => closeFileComposer(composerPath));
    dismissToastFor(targetKey);
    if (review.receipt?.queued === true) toast(SAVED_OFFLINE_TOAST);
    else if (mode === "single") toast("Comment posted");
    return { posted: true, closes };
  } catch (error) {
    failureToast("Comment failed", error, {
      label: "Show",
      key: targetKey,
      run: () => jumpToFailedFileComment(pr, path),
    });
    return { posted: false, reason: failureText("Comment failed", error) };
  }
};

/**
 * Posts a whole-file review comment (`subjectType: FILE`, no line) — either
 * joining the pending review ("review", the default) or posting immediately
 * as its own one-comment review ("single", GitHub's "Add single comment"),
 * same `mode` choice `addComment` offers for line comments. Same
 * offline/refetch semantics as `addComment`.
 *
 * Single-flighted on `fileCommentKey`, which replaces the per-path
 * `fileCommentInFlight` set this action used to keep: same idea, one
 * implementation, and the UI now renders from the same fact rather than from a
 * second private guard. Like `addComment`'s key it spans BOTH modes (one draft,
 * one comment) and, unlike the old set, it includes the PR ref — a path is only
 * unique within one PR. A deduped second call returns the first's promise, so
 * the composer still closes exactly once on success.
 */
export const addFileComment = (
  path: string,
  body: string,
  mode: CommentMode = "review",
  draftKeyOverride?: string,
  scopeOverride?: string,
): Promise<CommentOutcome> => {
  const pr = activePr();
  return runExclusive(fileCommentKey(pr, path), () => {
    const headPath = fileHeadPath(pr, path, scopeOverride);
    if (headPath === null) return refuse(NOT_AT_HEAD_FILE_TOAST);
    const refusal = commentModes({
      atCommit: false,
      range: false,
      pendingReview: hasPendingReview(pr),
    })[mode];
    if (refusal !== null) return refuse(refusal);
    return addFileCommentTo(pr, headPath, body, mode, draftKeyOverride, path);
  });
};

/** The refusal shown when a scope-local file has no counterpart in the PR's current diff. */
export const NOT_AT_HEAD_FILE_TOAST =
  "This file isn't part of the PR's current diff — comment on it from All changes";

/**
 * The HEAD path GitHub knows a file by, for a file-level comment drafted on
 * the ACTIVE scope's `scopePath`: the same name at head, or — in a scope
 * before a later rename — the renamed-to name (`headPathOf`). Null when the
 * file is not in the PR's base..head diff at all (touched by an earlier commit
 * and gone or reverted by head): GitHub's `subject_type: file` lookup at head
 * would fail, so the composer refuses instead of posting into "Comment
 * failed". Same session-missing rule as `resolveCommentAnchor`.
 */
const fileHeadPath = (pr: PrLocated, scopePath: string, scopeOverride?: string): string | null => {
  const scope = scopeOverride ?? useUi.getState().scope;
  if (scope === "head") return scopePath;
  const session = getSessionFor(pr);
  if (!session) return null;
  const headPath = headPathOf(session, scope, scopePath);
  return session.headFiles.some((file) => file.path === headPath) ? headPath : null;
};

/**
 * Edits a published review comment. Returns whether it actually succeeded —
 * the SAME pending comment renders in two places at once (the diff card's
 * `ThreadComment` and the review bar drawer's `PendingCommentRow`, both
 * sharing this one `editCommentKey`), and both editors used to close
 * unconditionally on save, discarding the user's revised body the moment a
 * PATCH failed. A caller now only closes on `true` — see `ReplyBox`'s
 * `replyToThreadFromInbox` for the precedent.
 */
export const updateComment = (id: string, body: string, base?: string): Promise<boolean> => {
  const pr = activePr();
  return runExclusive(editCommentKey(id), async () => {
    try {
      await mutateReview(
        pr,
        (operation) =>
          send<ReviewPayload>(
            "PATCH",
            withOperation(prUrl(pr, "/review/comments"), operation),
            { id, body, ...(base === undefined ? {} : { base }) },
            operation.binding,
          ),
        undefined,
        `comment:${id}`,
        { kind: "comment-change", id, body },
      );
      settleCommentEdit(pr, id, body);
      return true;
    } catch (error) {
      if (settleStaleComment(pr, error)) return false;
      if (!settleCommentEdit(pr, id, body, error)) failureToast("Edit failed", error);
      return false;
    }
  });
};

export const deleteComment = (id: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(deleteCommentKey(id), async () => {
    try {
      await mutateReview(
        pr,
        (operation) =>
          send<ReviewPayload>(
            "DELETE",
            withOperation(prUrl(pr, "/review/comments"), operation),
            {
              id,
            },
            operation.binding,
          ),
        undefined,
        `comment:${id}`,
        { kind: "comment-change", id },
      );
      clearEditDraft(pr, id);
    } catch (error) {
      if (isOutboxSending(error)) toast(OUTBOX_SENDING_TOAST);
      else failureToast("Delete failed", error);
    }
  });
};

export const adoptOutbox = async (
  entryIds: string[],
  targetPr?: PrRefPayload,
): Promise<ReviewWriteResult | null> => {
  const pr = targetPr === undefined ? activePr() : writableTarget(targetPr);
  try {
    const review = await mutateReview(pr, (operation) =>
      post<ReviewPayload>(
        withOperation(prUrl(pr, "/outbox/adopt"), operation),
        { entryIds },
        operation.binding,
      ),
    );
    return review;
  } catch (error) {
    failureToast("Adopt failed", error);
    return null;
  }
};

export const discardOutbox = async (
  entryIds: string[],
  targetPr?: PrRefPayload,
): Promise<ReviewWriteResult | null> => {
  const pr = targetPr === undefined ? activePr() : writableTarget(targetPr);
  try {
    const review = await mutateReview(pr, (operation) =>
      post<ReviewPayload>(
        withOperation(prUrl(pr, "/outbox/discard"), operation),
        { entryIds },
        operation.binding,
      ),
    );
    return review;
  } catch (error) {
    failureToast("Discard failed", error);
    return null;
  }
};

/**
 * Post again: outbox entries whose replay may have reached GitHub go back to the queue and are
 * replayed at once, by the user's choice alone.
 */
export const requeueOutbox = async (entryIds: string[]): Promise<ReviewWriteResult | null> => {
  const pr = activePr();
  try {
    return await mutateReview(pr, (operation) =>
      post<ReviewPayload>(
        withOperation(prUrl(pr, "/outbox/requeue"), operation),
        { entryIds },
        operation.binding,
      ),
    );
  } catch (error) {
    failureToast("Post again failed", error);
    return null;
  }
};

/**
 * A write gesture's draft cleanup: clears the draft `key` it sent, `sent`, across every surface,
 * and only while that draft still holds the text sent (answers whether it did). A draft written
 * there while the write was out (another reply to the same thread, the same key under another
 * account) is kept.
 */
const clearSentDraft = (pr: PrLocated, key: string, sent: string): boolean => {
  if (!forgetSentDraft(pr, key, sent)) return false;
  clearMountedDraftDom(key, pr.locator, sent);
  return true;
};

/**
 * `clearSentDraft`'s stored half: forgets draft `key` while it holds `sent` (or `alsoIf`, a copy
 * the write made moot); whether it did.
 */
const forgetSentDraft = (pr: PrLocated, key: string, sent: string, alsoIf?: string): boolean => {
  const stored = draftOf(pr, key);
  if (stored !== undefined && stored !== alsoIf && stored.trim() !== sent.trim()) return false;
  saveDraftFor(pr, key, "");
  return true;
};

/**
 * A posted comment's one cleanup, for every composer: clears the draft `key` it sent
 * (`clearSentDraft`) and closes its composer (`close`) only when that draft was still there and
 * its PR is still the active one. A composer on another PR since, or one that holds other text
 * (another account's, say), stays open. Answers whether it closed.
 */
const settleSentDraft = (pr: PrLocated, key: string, sent: string, close: () => void): boolean => {
  const closes = clearSentDraft(pr, key, sent) && isActive(pr);
  if (closes) close();
  return closes;
};

/** The same for the line composer whose draft is `key`: one on another anchor meanwhile stays. */
export const settleComposer = (pr: PrLocated, key: string, sent: string): boolean =>
  settleSentDraft(pr, key, sent, () =>
    useUi.setState((state) =>
      state.composer && composerDraftKey(state.composer) === key
        ? { composer: null, lineSelection: null }
        : {},
    ),
  );

/** Drops comment `id`'s edit draft on every surface. */
const clearEditDraft = (pr: PrLocated, id: string): void => {
  clearMountedDraftDom(editDraftKey(id), pr.locator);
  saveDraftFor(pr, editDraftKey(id), "");
};

/**
 * Replies to a thread. GitHub's semantics: the reply joins an open pending
 * review, or posts immediately when there is none — the refetched payload
 * tells which happened. Posted, `queued` says it landed in the server's
 * offline outbox (the inbox's reply-and-resolve skips the resolve then).
 */
const replyToThreadOn = async (
  pr: PrLocated,
  threadId: string,
  body: string,
  show: () => void,
  binding?: WriteBinding,
): Promise<
  { posted: true; closes: boolean; queued: boolean } | { posted: false; reason: string }
> => {
  const targetKey = replyDraftKey(threadId);
  try {
    const review = await mutateReview(
      pr,
      (operation) =>
        post<ReviewPayload>(
          withOperation(prUrl(pr, "/review/replies"), operation),
          {
            threadId,
            body,
          },
          operation.binding,
        ),
      undefined,
      undefined,
      temporaryComment(body, {
        type: "reply",
        threadId,
        pending: Boolean(getReviewFor(pr)?.pending),
      }),
      binding,
    );
    // Also on every other surface (a canned "Done" or an Inbox reply while DiffPane's ReplyBox
    // was open), and before `replyTo` closes, so unmount never resurrects it.
    const closes = settleSentDraft(pr, targetKey, body, () =>
      useUi.setState((state) => (state.replyTo === threadId ? { replyTo: null } : {})),
    );
    dismissToastFor(targetKey);
    const queued = review.receipt?.queued === true;
    if (queued) toast(SAVED_OFFLINE_TOAST);
    else toast(reviewOfWrite(review)?.pending ? "Reply added to pending review" : "Reply posted");
    return { posted: true, closes, queued };
  } catch (error) {
    failureToast("Reply failed", error, { label: "Show", key: targetKey, run: show });
    return { posted: false, reason: failureText("Reply failed", error) };
  }
};

/**
 * The diff view's thread reply. One key per thread, shared with the inbox's
 * reply gestures below: whichever surface issued it, a thread takes one reply
 * at a time — which is exactly the duplicate the user hit ("I clicked Done,
 * nothing happened, I clicked again, I got two Done comments").
 */
const threadFallbackLocation = (
  thread: ReviewThreadPayload | undefined,
): { path: string; side: Side; line: number } | undefined => {
  const line = thread ? (thread.line ?? thread.originalLine) : undefined;
  return thread && line !== null && line !== undefined
    ? { path: thread.path, side: thread.side, line }
    : undefined;
};

/**
 * Shared reply(+optional resolve) sequence for both the diff view and the
 * inbox: posts the reply first, skips the resolve with one honest toast when
 * the reply landed in the offline outbox (resolving requires GitHub), and
 * otherwise runs `resolveStep`. One gesture: the reply and the resolve both go under the binding
 * it started under, so a resolve after the PR was bound otherwise is refused, never sent as it.
 */
const replyWithOptionalResolveOn = async (
  pr: PrLocated,
  thread: ReviewThreadPayload,
  body: string,
  options: {
    resolve?: boolean;
    onBeforeReply?: () => void;
    showFailedReply: () => void;
    offlineAction?: ToastAction;
    resolveStep: (binding: WriteBinding) => Promise<void>;
  },
): Promise<CommentOutcome> => {
  if (options.resolve) options.onBeforeReply?.();
  const started = beginWriteGesture(pr);
  const binding = started instanceof Promise ? await started : started;
  const outcome = await replyToThreadOn(pr, thread.id, body, options.showFailedReply, binding);
  if (!outcome.posted || !options.resolve) return outcome;
  // Queued to the outbox (its answer, or its receipt once the answer was lost, says so): the
  // resolve needs GitHub, so it is skipped.
  if (outcome.queued) {
    toast("Reply saved locally — resolve skipped, it needs GitHub", options.offlineAction);
    return outcome;
  }
  await options.resolveStep(binding);
  return outcome;
};

/**
 * The diff view's thread reply. One key per thread, shared with the inbox's
 * reply gestures below: whichever surface issued it, a thread takes one reply
 * at a time — which is exactly the duplicate the user hit ("I clicked Done,
 * nothing happened, I clicked again, I got two Done comments").
 */
export const replyToThread = (threadId: string, body: string): Promise<CommentOutcome> => {
  const pr = activePr();
  const fallback = threadFallbackLocation(getReviewFor(pr)?.threads.find((t) => t.id === threadId));
  return runExclusive(replyKey(threadId), () =>
    replyToThreadOn(pr, threadId, body, () => void jumpToFailedReply(pr, threadId, fallback)),
  );
};

/**
 * Replies to `thread` and resolves it in one single-flight gesture from a diff
 * thread card (such as the canned `"Done"` button), sharing `replyWithOptionalResolveOn`
 * with `replyToThreadFromInbox` without advancing the inbox cursor.
 */
export const replyAndResolveThread = (
  thread: ReviewThreadPayload,
  body = "Done",
): Promise<CommentOutcome> => {
  const pr = activePr();
  const fallback = threadFallbackLocation(thread);
  return runExclusive(replyKey(thread.id), () =>
    replyWithOptionalResolveOn(pr, thread, body, {
      resolve: true,
      showFailedReply: () => void jumpToFailedReply(pr, thread.id, fallback),
      resolveStep: (binding) =>
        resolveThreadWithUndo(pr, thread.id, { fallbackPath: thread.path, binding }),
    }),
  );
};

/**
 * Resolve/unresolve against an explicit PR — for continuations that must keep
 * targeting their ORIGIN PR after an await (see `replyFromInboxOn`).
 * Optimistic: the flag flips in the cache before the request, so the thread
 * collapses (and the inbox's queue re-sorts) at click speed rather than after a
 * GitHub round-trip; a failure flips it back and toasts.
 */
const setThreadResolvedFor = async (
  ref: PrLocated,
  threadId: string,
  resolved: boolean,
  failureAction?: ToastAction,
  options?: {
    suppressFailureToast?: () => boolean;
    onBeforeFailureToast?: () => void;
    /** The binding of the gesture it is a step of (a reply's), else one begun now. */
    binding?: WriteBinding;
  },
): Promise<ReviewWriteResult | null> => {
  const tail = resolved ? "/review/resolve" : "/review/unresolve";
  try {
    return await mutateReview(
      ref,
      (operation) =>
        post<ReviewPayload>(
          withOperation(prUrl(ref, tail), operation),
          { threadId },
          operation.binding,
        ),
      { kind: "resolve", threadId, resolved },
      undefined,
      undefined,
      options?.binding,
    );
  } catch (error) {
    if (!options?.suppressFailureToast?.()) {
      options?.onBeforeFailureToast?.();
      failureToast(`${resolved ? "Resolve" : "Unresolve"} failed`, error, failureAction);
    }
    return null;
  }
};

const SKIP_UNRESOLVE = Symbol("skip-unresolve");

/**
 * Shared thread-resolve flow across Inbox and DiffPane:
 * 1. Advances the Inbox cursor (when `inboxThread` is supplied) and shows the
 *    `"Thread resolved"` + `"Undo"` snackbar synchronously at 0ms alongside the
 *    optimistic `mutateReview` flip — never waiting for GitHub's round-trip.
 * 2. Registers on `pr`'s universal Undo stack so both `u` and clicking `"Undo"`
 *    on the snackbar share one LIFO undo path.
 * 3. Chains early Undo via `runQueued(resolveKey(threadId), ...)` so pressing
 *    `u` or clicking `"Undo"` while `/review/resolve` is still in flight
 *    optimistically reopens the thread immediately and sequences `/review/unresolve`
 *    cleanly after `/review/resolve` finishes (or skips it if `/review/resolve` failed).
 */
const resolveThreadWithUndo = (
  pr: PrTab,
  threadId: string,
  options?: { inboxThread?: ReviewThreadPayload; fallbackPath?: string; binding?: WriteBinding },
): Promise<void> =>
  runExclusive(resolveKey(threadId), async () => {
    const inboxThread = options?.inboxThread;
    const threadPath =
      inboxThread?.path ??
      options?.fallbackPath ??
      getReviewFor(pr)?.threads.find((t) => t.id === threadId)?.path;

    if (inboxThread) advanceInboxPast(pr, inboxThread);

    const resolveToken = bumpUndoIntentToken();
    let undoTriggered = false;
    let markResolveSettled!: (didResolveOnServer: boolean) => void;
    const resolveSettled = new Promise<boolean>((resolve) => {
      markResolveSettled = resolve;
    });

    const runUndo = async (): Promise<void> => {
      undoTriggered = true;
      const myUndoToken = bumpUndoIntentToken();
      // Captured at the Undo, not once the resolve ahead of it settles: it is sent only as the
      // identity it was asked as.
      const binding = captureWriteBinding(pr.locator);
      const queuedUnresolve = runQueued(resolveKey(threadId), async () => {
        const didResolveOnServer = await resolveSettled;
        if (!didResolveOnServer) throw SKIP_UNRESOLVE;
        return settledReviewWrite(
          pr,
          (operation) =>
            post<ReviewPayload>(
              withOperation(prUrl(pr, "/review/unresolve"), operation),
              {
                threadId,
              },
              operation.binding,
            ),
          acknowledgedReview,
          binding,
        );
      });
      queuedUnresolve.catch(() => undefined);

      // Start the optimistic `{ resolved: false }` mutation BEFORE restoring
      // Inbox/Diff focus so `getReviewFor(pr)` already reads `isResolved: false`
      // (keeping `inboxFilter: "unresolved"` intact).
      const mutationPromise = projectReviewWrite(
        pr,
        () => queuedUnresolve,
        { kind: "resolve", threadId, resolved: false },
        undefined,
        undefined,
        binding,
      );

      if (inboxThread) {
        showInInbox(pr, threadId);
      } else if (isActive(pr)) {
        expandThread(threadId);
        if (threadPath && useUi.getState().dir === null && useUi.getState().path !== threadPath) {
          selectFile(threadPath);
        }
      }

      try {
        await mutationPromise;
        if (getUndoIntentToken() === myUndoToken) {
          toast("Undone: thread resolved");
        }
      } catch (error) {
        if (error === SKIP_UNRESOLVE) {
          if (getUndoIntentToken() === myUndoToken) {
            toast("Undone: thread resolved");
          }
          return;
        }
        if (getUndoIntentToken() === myUndoToken) {
          offerClientUndoToast({
            prKey: pr.locator,
            text: failureText("Undo failed", error),
            token: myUndoToken,
            targetKey: resolveKey(threadId),
            run: runUndo,
          });
        }
      }
    };

    const undoEntry = offerClientUndoToast({
      prKey: pr.locator,
      text: "Thread resolved",
      token: resolveToken,
      targetKey: resolveKey(threadId),
      run: runUndo,
    });

    const resolved = await setThreadResolvedFor(
      pr,
      threadId,
      true,
      inboxThread ? showInInboxAction(pr, threadId) : undefined,
      {
        suppressFailureToast: () => undoTriggered,
        onBeforeFailureToast: () => withdrawClientUndo(pr.locator, undoEntry.id),
        binding: options?.binding,
      },
    );
    if (resolved !== null) {
      markResolveSettled(true);
    } else {
      markResolveSettled(false);
      if (!undoTriggered) {
        withdrawClientUndo(pr.locator, undoEntry.id);
      }
    }
  });

export const setThreadResolved = (threadId: string, resolved: boolean): Promise<void> => {
  const pr = activePr();
  if (resolved) {
    return resolveThreadWithUndo(pr, threadId);
  }
  dropClientUndosByTarget(pr.locator, resolveKey(threadId));
  return runExclusive(resolveKey(threadId), async () => {
    await setThreadResolvedFor(pr, threadId, false);
  });
};

const requestReviewerOn = async (pr: PrLocated, login: string): Promise<void> => {
  try {
    await runChecksMutation(
      queryClient,
      pr,
      undefined,
      (binding) =>
        post<PrChecksPayload>(prUrl(pr, "/review/reviewers/request"), { login }, binding),
      `reviewer:${login}`,
    );
    toast(`Review re-requested from ${login}`);
  } catch (error) {
    failureToast("Re-request review failed", error);
  }
};

/**
 * Re-requests a review from `login` — the one mutation purr's checks/
 * reviewer-status layer adds (see the server's `github.requestReview` doc
 * for why this is the sanctioned exception to "review-only"). No offline
 * outbox: unlike a comment, there is nothing to queue for later — a failure
 * (offline included) just toasts, same as every other online-only mutation.
 *
 * Single-flighted through the registry like every other mutation here. It
 * previously kept its own module-level `Set` of in-flight `(PR, login)` pairs,
 * with `ReviewStatusPill` tracking a parallel `useState` for the disabled chip —
 * two guards for one mutation, which is exactly how the UI and the truth get to
 * disagree: unmounting the strip mid-request (a tab switch, a header re-key)
 * threw away the component's pending state, so the remounted chip rendered
 * enabled while the Set still held the key, and clicking it did nothing at all —
 * no request, no toast, a dead button. One key, read by both layers, cannot.
 */
export const requestReviewerAgain = (login: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(reviewerKey(pr, login), () => requestReviewerOn(pr, login));
};

/**
 * How many times each PR's checks cache (`PrChecksPayload` — the header's
 * chip/reviewer-pill/assignee-pill data source) has been written, ever —
 * the exact same discipline as `reviewWrites`/`setReviewFor`/`adoptReview`
 * above, applied to this second full-snapshot cache (see that trio's doc for
 * the rationale in full). It exists for the same reason: `addReviewer`,
 * `removeReviewer`, `addAssignee`, and `removeAssignee` hold FOUR DIFFERENT
 * single-flight keys (one per login, per direction), so two of them for
 * different logins are allowed to run concurrently — and each one's response
 * is a WHOLE `PrChecksPayload` snapshot taken server-side when THAT mutation
 * ran. Without ordering, add(alice) and add(bob) racing to completion in the
 * wrong order lets bob's slightly-older snapshot (taken before alice's write
 * landed) overwrite alice's, making alice transiently vanish from the
 * reviewer pill until the next 30s poll. Every write to this cache —
 * optimistic patches included, not just adopted server responses — goes
 * through `setChecksFor`, so this counts them all, same as `reviewWrites`.
 */
const addReviewerOn = async (pr: PrLocated, login: string): Promise<void> => {
  try {
    await runChecksMutation(
      queryClient,
      pr,
      { kind: "reviewer", login, active: true },
      (binding) => post<PrChecksPayload>(prUrl(pr, "/review/reviewers"), { login }, binding),
      `reviewer:${login}`,
    );
    toast(`Requested a review from ${login}`);
  } catch (error) {
    failureToast("Add reviewer failed", error);
  }
};

/**
 * Adds `login` as a new reviewer — the reviewer popover's typeahead row. To
 * GitHub's API this is the exact same mutation as re-requesting a review
 * from someone who already reviewed (see `github.requestReview`'s server-
 * side doc), but keyed separately (`reviewerAddKey`, not `reviewerKey`) so
 * the two UI gestures never contend for the same single-flight slot.
 */
export const addReviewer = (login: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(reviewerAddKey(pr, login), () => addReviewerOn(pr, login));
};

const removeReviewerOn = async (pr: PrLocated, login: string): Promise<void> => {
  try {
    await runChecksMutation(
      queryClient,
      pr,
      { kind: "reviewer", login, active: false },
      (binding) =>
        send<PrChecksPayload>("DELETE", prUrl(pr, "/review/reviewers"), { login }, binding),
      `reviewer:${login}`,
    );
    toast(`Removed the review request for ${login}`);
  } catch (error) {
    failureToast("Remove reviewer failed", error);
  }
};

/**
 * Removes a still-PENDING review request — GitHub has no API to un-submit a
 * completed review (see `github.removeReviewRequest`'s doc), so the reviewer
 * popover only ever offers this "×" on a row whose state is still
 * `REQUESTED` (see `ReviewStatusPill.tsx`).
 */
export const removeReviewer = (login: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(reviewerAddKey(pr, login), () => removeReviewerOn(pr, login));
};

const addAssigneeOn = async (pr: PrLocated, login: string): Promise<void> => {
  try {
    await runChecksMutation(
      queryClient,
      pr,
      { kind: "assignee", login, active: true },
      (binding) => post<PrChecksPayload>(prUrl(pr, "/review/assignees"), { login }, binding),
      `assignee:${login}`,
    );
    toast(`Assigned ${login}`);
  } catch (error) {
    failureToast("Assign failed", error);
  }
};

/** Assigns `login` to the PR — the assignees popover's typeahead row. */
export const addAssignee = (login: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(assigneeKey(pr, login), () => addAssigneeOn(pr, login));
};

const removeAssigneeOn = async (pr: PrLocated, login: string): Promise<void> => {
  try {
    await runChecksMutation(
      queryClient,
      pr,
      { kind: "assignee", login, active: false },
      (binding) =>
        send<PrChecksPayload>("DELETE", prUrl(pr, "/review/assignees"), { login }, binding),
      `assignee:${login}`,
    );
    toast(`Unassigned ${login}`);
  } catch (error) {
    failureToast("Unassign failed", error);
  }
};

const setPrDraftOn = async (pr: PrLocated, draft: boolean): Promise<void> => {
  try {
    await runChecksMutation(
      queryClient,
      pr,
      { kind: "draft", draft },
      (binding) => post<PrChecksPayload>(prUrl(pr, "/review/draft"), { draft }, binding),
      "draft",
    );
    // The merge box reads draftness on its own (its strip and gate): reread it now.
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    toast(draft ? "Converted to draft" : "Marked ready for review");
  } catch (error) {
    failureToast("Couldn't change draft state", error);
  }
};

/** Marks the active PR ready for review (`false`) or converts it to a draft (`true`). */
export const setPrDraft = (draft: boolean): Promise<void> => {
  const pr = activePr();
  return runExclusive(prStageKey(pr), () => setPrDraftOn(pr, draft));
};

const setPrClosedOn = async (pr: PrLocated, closed: boolean): Promise<void> => {
  const action = closed ? "close" : "reopen";
  try {
    await runChecksMutation(
      queryClient,
      pr,
      { kind: "state", closed },
      (binding) => post<PrChecksPayload>(prUrl(pr, "/review/state"), { action }, binding),
      "state",
    );
    // The merge box reads the PR's state on its own: reread it now.
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    toast(closed ? "Pull request closed" : "Pull request reopened");
  } catch (error) {
    failureToast(
      closed ? "Couldn't close the pull request" : "Couldn't reopen the pull request",
      error,
    );
  }
};

/** Closes the active PR (`true`) or reopens it (`false`). */
export const setPrClosed = (closed: boolean): Promise<void> => {
  const pr = activePr();
  return runExclusive(prStageKey(pr), () => setPrClosedOn(pr, closed));
};

/** Unassigns `login` from the PR — the assignees popover's "×" row. */
export const removeAssignee = (login: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(assigneeKey(pr, login), () => removeAssigneeOn(pr, login));
};

/* ------------------------------------------------------------- the merge box
 *
 * The one irreversible, publicly visible mutation purr performs. Two things make
 * these actions unlike every other write in this file:
 *
 *   1. NO OPTIMISTIC PATCH. Every other mutation here patches the cache first and
 *      rolls back on failure. An optimistic "merged" chip for an action that might
 *      not have happened is precisely the lie the whole design avoids — so the
 *      chip flips only on the server's own post-merge `PrChecksPayload`.
 *   2. The refusal codes are the interesting path, not the exception. A 409 leaves
 *      the box expanded with the user's edited message intact and refetches the
 *      box; the user then sees the NEW status strip and decides again.
 */

/**
 * Merges the active PR. `input` comes from `lib/mergeBox.ts`'s `mergeRequestFor`,
 * which is the one place the body is built — including `expectedHeadOid`, which is
 * always the head the BOX payload described, never the session's or the poller's
 * (§3.3).
 *
 * The success path, in §3.8's order: adopt the response's checks (flipping the
 * header chip to "merged", locking the reviewer/assignee pills), then re-fetch the
 * review payload so the timeline's `MergedEvent` row appears directly above the
 * box, then toast. The review re-fetch is best-effort — a merge that landed must
 * not report failure because its timeline refresh did not.
 */
const mergePullRequestOn = async (
  pr: PrLocated,
  input: MergeRequestBody,
): Promise<MergeResultPayload> => {
  // Remembered BEFORE the request: the SSE event for this operation can arrive
  // before the HTTP answer, or the answer can be lost (async-merge spec §4.5).
  rememberSubmitted(input.clientToken);
  try {
    let result!: MergeResultPayload;
    await runChecksMutation(
      queryClient,
      pr,
      undefined,
      async (binding) => {
        result = await post<MergeResultPayload>(prUrl(pr, "/merge"), input, binding);
        return result.checks;
      },
      "merge",
    );
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    if (result.operation.state === "merged") {
      // The timeline's merged row. Keyed by the PINNED ref, so a tab switch during
      // the request cannot land this on the new tab's cache (§3.6).
      try {
        await ensureActing(pr);
        await queryClient.fetchQuery({ ...reviewQuery(pr), staleTime: 0 });
      } catch {
        // The merge landed; a stale timeline for one poll is not worth an error.
      }
    }
    if (result.operation.state === "pending" || result.operation.state === "submitting") {
      // GitHub accepted it and is still merging: the box follows the operation.
      toast(MERGING_IN_BACKGROUND);
    }
    // The one settle path: caches, the single "Merged #n" toast, the ack.
    settleMergeOperation(result.operation);
    // A failed branch deletion is its own line, never folded into the merge's —
    // the merge succeeded and the user needs to know both facts separately (§1.7).
    if (result.branchDeleteError !== undefined) {
      toast(`Merged, but the branch wasn't deleted: ${result.branchDeleteError}`);
    }
    return result;
  } catch (error) {
    // Nothing to roll back (no optimistic patch). The box is refetched so the user
    // sees the state that refused them, with their edited message still in place.
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    const operation = error instanceof ApiError ? operationIn(error.payload) : null;
    if (operation !== null) settleMergeOperation(operation);
    // A failed operation of ours toasts through the settle path; anything else here.
    if (operation?.state !== "failed" || operation.clientToken !== input.clientToken) {
      if (error instanceof ApiError && error.code === "repository-moved") {
        toast(mergeFailed(error.message, "repository-moved"));
      } else if (error instanceof ApiError && error.code === "rate-limited") {
        toast(mergeFailed(error.message, "rate-limited"));
      } else {
        failureToast("Merge failed", error);
      }
    }
    throw error;
  }
};

/** The operation a refusal carries, when it carries one (async-merge spec §3.6). */
const operationIn = (payload: Record<string, unknown>): MergeOperationView | null => {
  const candidate = payload.operation;
  return typeof candidate === "object" &&
    candidate !== null &&
    "opId" in candidate &&
    "revision" in candidate &&
    "state" in candidate
    ? // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own MergeOperationView, checked by its identifying fields
      (candidate as MergeOperationView)
    : null;
};

/**
 * Sends operation `name` that the change's provider declares (`POST <change>/<provider>/<name>`)
 * as every local write is settled (`settledReviewWrite`): under its operation id, so an answer
 * lost on the way is looked up (`…/review/ops/<id>`) and an operation that ran succeeds, never
 * reported failed nor run again. Answers the change it made in this one's place, if it made one.
 */
export const sendProviderOperation = async (
  pr: PrTab,
  provider: string,
  name: string,
): Promise<DeclaredOperationAnswer> => {
  const binding = await beginWriteGesture(pr);
  return await settledReviewWrite(
    pr,
    (operation) =>
      post<DeclaredOperationAnswer>(
        withOperation(prUrl(pr, `/${provider}/${name}`), operation),
        undefined,
        operation.binding,
      ),
    // Settled from its lookup: what its receipt names.
    ({ receipt }): DeclaredOperationAnswer => ({
      ok: true,
      ...(receipt.replacedBy === undefined ? {} : { replacedBy: receipt.replacedBy }),
    }),
    binding,
    MAY_NOT_BE_SAVED_TEXT,
  );
};

/**
 * `sendProviderOperation`, then the change refreshed as Refresh refreshes it: the operation may
 * move the change or its state.
 */
export const runProviderOperation = async (
  pr: PrTab,
  provider: string,
  name: string,
): Promise<void> => {
  await sendProviderOperation(pr, provider, name);
  await refreshPr(pr, true, { quiet: true });
};

export const mergePullRequest = (input: MergeRequestBody): Promise<MergeResultPayload> => {
  const pr = activePr();
  return runExclusive(mergeKey(pr), () => mergePullRequestOn(pr, input));
};

/**
 * Deletes the merged PR's head branch — the post-merge box's **Delete branch**
 * button, which is both GitHub's own affordance and the retry for a deletion that
 * failed during the merge (or was never opted into). Its own single-flight key, so
 * it never contends with `mergeKey`.
 */
const deleteHeadBranchOn = async (pr: PrLocated): Promise<void> => {
  try {
    let result!: DeleteBranchResultPayload;
    await runChecksMutation(
      queryClient,
      pr,
      undefined,
      async (binding) => {
        result = await post<DeleteBranchResultPayload>(
          prUrl(pr, "/merge/delete-branch"),
          {},
          binding,
        );
        return result.checks;
      },
      "merge",
    );
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    toast(
      result.branchDeleted
        ? "Branch deleted"
        : `Couldn't delete the branch: ${result.branchDeleteError ?? "unknown error"}`,
    );
  } catch (error) {
    failureToast("Delete branch failed", error);
  }
};

export const deleteHeadBranch = (): Promise<void> => {
  const pr = activePr();
  return runExclusive(deleteBranchKey(pr), () => deleteHeadBranchOn(pr));
};

/**
 * Enables auto-merge on the active PR.
 */
const enableAutoMergeOn = async (
  pr: PrRefPayload,
  input: EnableAutoMergeRequestBody,
): Promise<EnableAutoMergeResultPayload> => {
  try {
    const result = await runPrWrite(pr, () =>
      post<EnableAutoMergeResultPayload>(prUrl(pr, "/merge/enable-auto"), input),
    );
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    toast(
      input.action === "enable_auto_merge"
        ? autoMergeEnabledToast({
            number: pr.number,
            method: input.method,
          })
        : mergeWhenReadyToast({ number: pr.number }),
    );
    return result;
  } catch (error) {
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    failureToast("Failed to enable auto-merge", error);
    throw error;
  }
};

export const enableAutoMerge = (
  input: EnableAutoMergeRequestBody,
): Promise<EnableAutoMergeResultPayload> => {
  const pr = activePr();
  return runExclusive(autoMergeKey(pr), () => enableAutoMergeOn(pr, input));
};

/**
 * Disables auto-merge on the active PR.
 */
const disableAutoMergeOn = async (pr: PrRefPayload): Promise<DisableAutoMergeResultPayload> => {
  try {
    const result = await runPrWrite(pr, () =>
      post<DisableAutoMergeResultPayload>(prUrl(pr, "/merge/disable-auto"), {}),
    );
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    toast(autoMergeDisabledToast({ number: pr.number }));
    return result;
  } catch (error) {
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    failureToast("Failed to disable auto-merge", error);
    throw error;
  }
};

export const disableAutoMerge = (): Promise<DisableAutoMergeResultPayload> => {
  const pr = activePr();
  return runExclusive(autoMergeKey(pr), () => disableAutoMergeOn(pr));
};

const dequeueOn = async (pr: PrRefPayload): Promise<DequeueResultPayload> => {
  try {
    const result = await runPrWrite(pr, () =>
      post<DequeueResultPayload>(prUrl(pr, "/merge/dequeue"), {}),
    );
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    toast(removedFromQueueToast({ number: pr.number }));
    return result;
  } catch (error) {
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    failureToast("Failed to remove from the merge queue", error);
    throw error;
  }
};

/** Takes the active PR out of its merge queue — immediate, as on GitHub (§4.7). */
export const dequeueFromMergeQueue = (): Promise<DequeueResultPayload> => {
  const pr = activePr();
  return runExclusive(dequeueKey(pr), () => dequeueOn(pr));
};

const runBranchWrite = async <T>(input: {
  pr: PrTab;
  url: string;
  body: unknown;
  failurePrefix: string;
  successText: (result: T) => string;
  failureText: (error: unknown) => unknown;
  didMoveHead: (result: T) => boolean;
  didMoveHeadOnError?: (error: unknown) => boolean;
}): Promise<T> => {
  const {
    pr,
    url,
    body,
    failurePrefix,
    successText,
    failureText: resolveFailureText,
    didMoveHead,
    didMoveHeadOnError,
  } = input;
  const syncMovedHead = (): Promise<void> =>
    runExclusive(refreshKey(pr), () => refreshPr(pr, true, { quiet: true }));
  try {
    const result = await runPrWrite(pr, () => post<T>(url, body));
    toast(successText(result));
    // Sequenced deliberately: when this write moved the active PR's head,
    // `syncMovedHead` rebuilds the session on the server, resets the poller's
    // baseline (`headMoved: false`), and settles `statusKey(pr)` first. If
    // `MergeBox`'s `updatedAt` effect already started or completed a box read
    // during `syncMovedHead`, join or reuse that read rather than issuing a
    // second `GET .../merge` GraphQL call.
    const boxUpdatedBefore = queryClient.getQueryState(mergeBoxKey(pr))?.dataUpdatedAt ?? 0;
    if (didMoveHead(result)) {
      await syncMovedHead();
    }
    const boxState = queryClient.getQueryState(mergeBoxKey(pr));
    if (boxState?.fetchStatus === "fetching") {
      await queryClient.refetchQueries(
        { queryKey: mergeBoxKey(pr), exact: true, type: "active" },
        { cancelRefetch: false },
      );
    } else if ((boxState?.dataUpdatedAt ?? 0) <= boxUpdatedBefore || boxState?.isInvalidated) {
      await queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    }
    return result;
  } catch (error) {
    if (didMoveHeadOnError?.(error)) {
      void syncMovedHead();
    }
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(pr) });
    failureToast(failurePrefix, resolveFailureText(error));
    throw error;
  }
};

const updateBranchOn = async (
  pr: PrRefPayload,
  method: UpdateBranchMethod,
  box: Pick<MergeBoxPayload, "headRefOid" | "headRefName" | "baseRefName">,
): Promise<UpdateBranchResultPayload> => {
  const { baseRefName, headRefName } = box;
  return runBranchWrite<UpdateBranchResultPayload>({
    pr,
    url: prUrl(pr, "/merge/update-branch"),
    body: {
      expectedHeadOid: box.headRefOid,
      method,
    },
    failurePrefix: "Update branch failed",
    successText: (result) =>
      result.landed
        ? updateBranchSuccessToast(headRefName, baseRefName)
        : updateBranchPendingToast(headRefName),
    failureText: (error) =>
      error instanceof ApiError && error.code === "update_conflict"
        ? updateBranchConflictMessage(baseRefName)
        : error,
    didMoveHead: (result) => result.landed,
  });
};

/**
 * Updates the active PR's head branch from its base branch (update-branch design §4).
 */
export const updateBranch = (
  method: UpdateBranchMethod,
  box: Pick<MergeBoxPayload, "headRefOid" | "headRefName" | "baseRefName">,
): Promise<UpdateBranchResultPayload> => {
  const pr = activePr();
  return runExclusive(updateBranchKey(pr), () => updateBranchOn(pr, method, box));
};

const rebaseStackOn = async (
  pr: PrRefPayload,
  box: Pick<MergeBoxPayload, "baseRefName" | "stackRebase" | "stack">,
): Promise<RebaseStackResultPayload> => {
  const pin = box.stackRebase?.pin ?? "";
  return runBranchWrite<RebaseStackResultPayload>({
    pr,
    url: prUrl(pr, "/merge/rebase-stack"),
    body: {
      pin,
    },
    failurePrefix: "Rebase stack failed",
    successText: (result) => {
      const lowest = box.stackRebase?.behind[0];
      const targetBase = lowest?.baseRefName ?? box.stack?.baseRefName ?? box.baseRefName;
      return stackRebaseSuccessToast(result.rebased, targetBase);
    },
    failureText: (error) => {
      if (error instanceof ApiError) {
        const failedAt =
          typeof error.payload.failedAt === "number" ? error.payload.failedAt : undefined;
        const failedBase =
          failedAt !== undefined
            ? // A layer above the first one rebased was not behind before the
              // cascade; its base is the layer below it, just rewritten.
              (box.stackRebase?.behind.find((b) => b.number === failedAt)?.baseRefName ??
              "the layer below it")
            : undefined;
        if (failedAt !== undefined && error.code === "update_conflict" && failedBase) {
          return stackRebaseConflictMessage(failedAt, failedBase);
        }
        if (failedAt !== undefined && !error.message.includes(`#${failedAt}`)) {
          return `#${failedAt}: ${error.message}`;
        }
      }
      return error;
    },
    didMoveHead: (result) => result.rebased.includes(pr.number),
    // The push is atomic. Only a lost acknowledgement leaves the remote uncertain.
    didMoveHeadOnError: (error) => error instanceof ApiError && error.code === "outcome_unknown",
  });
};

/**
 * Rebases the unmerged stack layers onto their bases (rebase-stack design §5).
 */
export const rebaseStack = (
  box: Pick<MergeBoxPayload, "baseRefName" | "stackRebase" | "stack">,
): Promise<RebaseStackResultPayload> => {
  const pr = activePr();
  return runExclusive(rebaseStackKey(pr), () => rebaseStackOn(pr, box));
};

/**
 * Toggles the viewer's reaction on any comment, optimistically: the cache
 * flips immediately, the request follows, and a failure refetches the truth.
 */
const toggleReactionOn = async (
  pr: PrLocated,
  subjectId: string,
  content: ReactionContent,
): Promise<void> => {
  const cached = getReviewFor(pr);
  const base = queryClient.getQueryData(reviewQuery(pr).queryKey);
  if (!cached || !base) return;
  const remove = viewerHasReaction(
    [...cached.threads.flatMap((thread) => thread.comments), ...cached.conversation].find(
      (comment) => comment.id === subjectId,
    )?.reactions ?? [],
    content,
  );
  try {
    await runReviewMutation(
      queryClient,
      pr,
      { kind: "reaction", subjectId, content, active: !remove },
      (binding) =>
        settledReviewWrite(
          pr,
          async (operation) => {
            const { receipt } = await post<{ receipt: WriteReceipt }>(
              withOperation(prUrl(pr, "/review/reactions"), operation),
              { subjectId, content, remove },
              operation.binding,
            );
            return { ...base, receipt };
          },
          acknowledgedReview,
          binding,
        ),
      `reaction:${subjectId}:${content}`,
    );
  } catch (error) {
    failureToast("Reaction failed", error);
  }
};

/**
 * Already optimistic, and now single-flighted per emoji: without the registry
 * the chip could be double-toggled — the second click reads the ALREADY-flipped
 * cache, computes the opposite `remove`, and the two requests race to decide
 * whether the reaction exists. One emoji per comment at a time; the comment's
 * other emojis stay independently clickable.
 */
export const toggleReaction = (subjectId: string, content: ReactionContent): Promise<void> => {
  const pr = activePr();
  return runExclusive(reactionKey(subjectId, content), () =>
    toggleReactionOn(pr, subjectId, content),
  );
};

/**
 * Posts a comment on the PR conversation. Returns whether it was ACCEPTED (a
 * successful post, or an offline outbox acceptance) — the composer clears its
 * draft only then, the same convention `replyToThreadFromInbox` and
 * `addFileComment` already use.
 *
 * The boolean exists because the alternative is guesswork: this action swallows
 * its own failure into a toast, so its promise resolves either way, and the
 * composer used to infer success by comparing `review.conversation.length`
 * across the await. Length growth is not a success signal — a mutation's
 * response is a whole review snapshot, so ANY overlapping write (see
 * `adoptReview`) can grow that array for an unrelated reason, and the composer
 * would read a failed post as success and wipe the user's text. That is the very
 * data loss the caller was trying to prevent, through a different door.
 */
export const addConversationComment = (body: string): Promise<boolean> => {
  const pr = activePr();
  return runExclusive(conversationCommentKey(pr), async () => {
    try {
      const review = await mutateReview(
        pr,
        (operation) =>
          post<ReviewPayload>(
            withOperation(prUrl(pr, "/review/conversation"), operation),
            {
              body,
            },
            operation.binding,
          ),
        undefined,
        undefined,
        temporaryComment(body, { type: "conversation" }),
      );
      clearSentDraft(pr, conversationDraftKey(), body);
      dismissToastFor(conversationDraftKey());
      toast(review.receipt?.queued === true ? SAVED_OFFLINE_TOAST : "Comment posted");
      return true;
    } catch (error) {
      failureToast("Comment failed", error, {
        label: "Show",
        key: conversationDraftKey(),
        run: () => jumpToFailedConversationComment(pr),
      });
      return false;
    }
  });
};

/** Edits a conversation (issue) comment — offered only when `viewerCanUpdate`.
 * Same shape as `updateComment` and for the same reason: `ConversationComment`
 * used to close its editor unconditionally, discarding the revised body on a
 * failed PATCH. Returns whether it succeeded; the caller only closes on `true`. */
export const updateConversationComment = (
  id: string,
  body: string,
  base?: string,
): Promise<boolean> => {
  const pr = activePr();
  return runExclusive(editCommentKey(id), async () => {
    try {
      await mutateReview(
        pr,
        (operation) =>
          send<ReviewPayload>(
            "PATCH",
            withOperation(prUrl(pr, "/review/conversation"), operation),
            { id, body, ...(base === undefined ? {} : { base }) },
            operation.binding,
          ),
        undefined,
        `comment:${id}`,
        { kind: "comment-change", id, body },
      );
      settleCommentEdit(pr, id, body);
      return true;
    } catch (error) {
      if (settleStaleComment(pr, error)) return false;
      if (!settleCommentEdit(pr, id, body, error)) failureToast("Edit failed", error);
      return false;
    }
  });
};

/** Edits a submitted PullRequestReview's body — offered only when `viewerCanUpdate` and `body` is non-empty. */
export const updateSubmittedReview = (
  id: string,
  body: string,
  base?: string,
): Promise<boolean> => {
  const pr = activePr();
  return runExclusive(editCommentKey(id), async () => {
    try {
      await mutateReview(
        pr,
        (operation) =>
          send<ReviewPayload>(
            "PATCH",
            withOperation(prUrl(pr, "/review/reviews"), operation),
            { id, body, ...(base === undefined ? {} : { base }) },
            operation.binding,
          ),
        undefined,
        `review:${id}`,
        { kind: "comment-change", id, body },
      );
      clearSentDraft(pr, editDraftKey(id), body);
      return true;
    } catch (error) {
      if (!settleStaleComment(pr, error)) failureToast("Edit failed", error);
      return false;
    }
  });
};

/** Deletes a conversation (issue) comment — offered only when `viewerCanDelete`. */
export const deleteConversationComment = (id: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(deleteCommentKey(id), async () => {
    try {
      await mutateReview(
        pr,
        (operation) =>
          send<ReviewPayload>(
            "DELETE",
            withOperation(prUrl(pr, "/review/conversation"), operation),
            { id },
            operation.binding,
          ),
        undefined,
        `comment:${id}`,
        { kind: "comment-change", id },
      );
      clearEditDraft(pr, id);
    } catch (error) {
      if (isOutboxSending(error)) toast(OUTBOX_SENDING_TOAST);
      else failureToast("Delete failed", error);
    }
  });
};

/* ---------------------------------------------------------------- notes */

const mutateNotes = async (
  pr: PrLocated,
  fn: (urlSuffix: string) => Promise<NotesPayload>,
): Promise<NotesPayload | null> => {
  const client = queryClient;
  const pin = getNormalizedPin(pr);
  return mutateNotesQuery(client, pr, pin, fn);
};

/**
 * Creates a note on `side`/`line` of the ACTIVE panel's file, keyed by that
 * file's blob in the CURRENT scope — the same blob-at-scope lookup
 * `setReviewed` uses, so a note set while reviewing a single commit keys to
 * that commit's blob, not head's.
 */
export const createNote = (
  side: Side,
  line: number,
  name: string,
  note?: string,
  target?: {
    path?: string | null;
    blobSha?: string | null;
    scope?: string;
    /** Called by the request that ran, once it saved; never for a call that only joined it. */
    onSaved?: () => void;
  },
): Promise<void> => {
  const pr = activePr();
  const targetPath = target?.path ?? useUi.getState().path;
  return runExclusive(
    createNoteKey(pr, side, line) + (targetPath ? `:${targetPath}` : ""),
    async () => {
      const blobSha =
        target?.blobSha ||
        (side === "LEFT" && targetPath
          ? displayedModel(undefined, targetPath)?.source?.file.oldBlob ||
            reviewModel("rabbit-hole", targetPath)?.source?.file.oldBlob ||
            null
          : null) ||
        fileEntry(targetPath, target?.scope)?.blob ||
        null;
      if (!blobSha) {
        toast("Select a file first");
        return;
      }
      try {
        // The write can also end without being sent, or with an answer nothing here can show.
        let saved = false;
        await mutateNotes(pr, async (suffix) => {
          const notes = await post<NotesPayload>(prUrl(pr, `/notes${suffix}`), {
            blobSha,
            line,
            side,
            name,
            ...(note ? { note } : {}),
          });
          saved = true;
          return notes;
        });
        if (saved) target?.onSaved?.();
      } catch (error) {
        toast(`Note failed: ${message(error)}`);
      }
    },
  );
};

/**
 * Rename and delete of one note share a key — two edits of one row, and a
 * delete racing its own rename would decide the row's fate by arrival order.
 *
 * Returns whether the rename actually succeeded: `NoteChip`'s popover used
 * to close unconditionally on Save, discarding a typed name/note the moment
 * the PATCH failed. A caller now only closes on `true`.
 */
export const renameNote = (
  id: string,
  patch: { name?: string; note?: string },
): Promise<boolean> => {
  const pr = activePr();
  return runExclusive(noteKey(id), async () => {
    try {
      const res = await mutateNotes(pr, (suffix) =>
        send<NotesPayload>("PATCH", prUrl(pr, `/notes/${encodeURIComponent(id)}${suffix}`), patch),
      );
      return res !== null;
    } catch (error) {
      toast(`Rename failed: ${message(error)}`);
      return false;
    }
  });
};

export const deleteNote = (id: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(noteKey(id), async () => {
    try {
      await mutateNotes(pr, (suffix) =>
        send<NotesPayload>("DELETE", prUrl(pr, `/notes/${encodeURIComponent(id)}${suffix}`)),
      );
      toast("Note deleted");
    } catch (error) {
      toast(`Delete failed: ${message(error)}`);
    }
  });
};

/* ---------------------------------------------------------------- marks */

export const batchSetMarks = async (
  changes: MarkChange[],
  options?: {
    scope?: string;
    expectedBase?: string;
    expectedHead?: string;
    /** The whitespace setting the lines are of; the one on screen, unless named. */
    mode?: WhitespaceMode;
    /** The setting they were read with, where that is not the reader's. */
    linesMode?: WhitespaceMode;
    names?: { path: string }[];
    /** Files to check whole in the same write. None of them may be in `changes` too. */
    files?: { path: string; reviewed: boolean }[];
    /** Run right before it is sent, which can be after others. Throws `NotSentError` to stop it. */
    beforeSend?: (() => void) | undefined;
    /**
     * Called with an answer that was taken as the PR's state, not one for versions the PR has
     * left since. `offerUndo` offers its Undo, while that is the newest one of the PR on screen.
     */
    accepted?: (answer: MarkBatchResponse, offerUndo: (text: string) => void) => void;
  },
): Promise<MarkBatchResponse | undefined> => {
  const pr = writablePr(useUi.getState().pr);
  const { names = [], files = [] } = options ?? {};
  if (!pr || changes.length + names.length + files.length === 0) return undefined;
  const session = queryClient.getQueryData(sessionQuery(pr).queryKey);
  if (!session) return undefined;
  // A write names its own scope when it is not the view's: a changed-since-review snippet writes in `since:<oid>` from All changes.
  const scope = options?.scope ?? useUi.getState().scope ?? "head";

  const snapshotId = session.snapshotId ?? "unbound";
  const ws = session.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  const prevMarks = queryClient.getQueryData(marksQuery(pr, snapshotId, scope, ws).queryKey);

  // Require server-provided base and head revisions. When unavailable, do not attempt the write
  // or guess locally; surface as not-ready rather than attempting a doomed write.
  const isHeadScope = !scope || scope === "head";
  const mode = options?.mode ?? modeOf(useUi.getState());
  const expectedBase =
    options?.expectedBase ?? prevMarks?.base ?? (isHeadScope ? session.base : undefined);
  const expectedHead =
    options?.expectedHead ?? prevMarks?.head ?? (isHeadScope ? session.head : undefined);

  if (!expectedBase || !expectedHead) {
    toast(REVIEW_NOT_READY_TOAST);
    return undefined;
  }

  // The write's optimism — its lines in the marks, the files it unmarks
  // lines of — is one pending entry, composed on read (pending-optimism
  // spec §2.7). Every line write adds one, a names-only write too: the
  // marks freshness guards count it as queued.
  const composed = getSessionFor(pr) ?? session;
  const identities = captureIdentities(composed, scope, prevMarks);
  const entry: PendingReview = {
    scope: marksScopeOf(scope),
    revs: scopeRevs(composed, scope),
    headRevs: scopeRevs(composed, "head"),
    change: {
      kind: "lines",
      changes: [...changes],
      ...(files.length > 0
        ? { verdicts: new Map(files.map(({ path, reviewed }) => [path, reviewed])) }
        : {}),
      // The revisions the rows were drawn against: the stored payload's when there is one.
      marks: prevMarks
        ? { base: prevMarks.base, head: prevMarks.head, mode: prevMarks.mode }
        : { base: expectedBase, head: expectedHead, mode },
    },
    seq: nextPendingSeq(),
    requestedPin: getNormalizedPin(pr),
  };
  const writeToken = bumpUndoIntentToken();
  const stackEntry = pushServerUndoWrite(pr.locator, writeToken);
  addPending(pr, entry);

  const outcome = await enqueue<MarkBatchResponse>(pr, {
    intent: entry,
    send: (operation) => {
      options?.beforeSend?.();
      return post<MarkBatchResponse>(
        withOperation(prUrl(pr, "/marks/batch"), operation),
        {
          scope,
          expectedBase,
          expectedHead,
          changes,
          mode,
          ...(options?.linesMode ? { linesMode: options.linesMode } : {}),
          ...(options?.names ? { names } : {}),
          ...(files.length > 0 ? { files } : {}),
        },
        operation.binding,
      );
    },
    landed: (out) => {
      reviewWriteLanded(pr, writeToken);
      if (out.kind === "answered") {
        const res = out.answer;
        if (!checkFamilyBSnapshot(pr, entry, res.snapshotId)) {
          settleServerUndoWrite(stackEntry, null);
          return;
        }
        settleServerUndoWrite(stackEntry, res.transactionId);
        const currentRev = Math.max(
          composed?.stamp?.revision ?? 0,
          prevMarks?.stamp?.revision ?? 0,
        );
        const currentEpoch = composed?.stamp?.epoch ?? 1;
        const at = typeof res.at === "number" ? res.at : currentRev + 1;
        const epoch = typeof res.epoch === "number" ? res.epoch : currentEpoch;
        acknowledge(pr, entry, {
          at,
          epoch,
          identities: res.identities ?? identities,
          rows: res.views,
          summary: res.summary,
          marks: { scope: marksScopeOf(scope), coverage: res.coverage },
          undoTop: res.undoTop,
          ...(res.mode ? { mode: res.mode } : {}),
        });
        if (epoch !== epochOf(pr)) {
          needAll(pr, "fresh");
        } else {
          const latest = getSessionFor(pr);
          const currentHeadId = latest?.identities?.head ?? latest?.head;
          const answerHeadId = payloadHeadIdentity(res) ?? identities["head"];
          const headMoved =
            (latest !== undefined && res.head !== latest.head) ||
            (latest !== undefined &&
              currentHeadId !== undefined &&
              answerHeadId !== undefined &&
              answerHeadId !== currentHeadId);
          if (headMoved) {
            needAll(pr, "fresh");
          } else {
            needAll(pr, at);
          }
        }
        options?.accepted?.(res, (text) => {
          if (!isActive(pr) || !isNewestUndo(stackEntry)) return;
          offerUndo(pr, text, res.transactionId, { token: writeToken });
        });
      } else {
        if (out.kind !== "committed") settleServerUndoWrite(stackEntry, null);
        landQueuedReviewWrite(pr, entry, out, identities, {
          // Sent again only to the PR it was written to, while it is the one on screen, and for the
          // same lines: those of its versions and its whitespace setting.
          again: () =>
            isActive(pr)
              ? batchSetMarks(changes, { ...options, scope, expectedBase, expectedHead, mode })
              : Promise.resolve(),
          refused: markFailed,
        });
      }
    },
  });

  // Offered again by its toast: not a failure.
  if (outcome.kind === "refused" && !offeredAgain(outcome)) throw new Error(outcome.reason);

  return outcome.kind === "answered" ? outcome.answer : undefined;
};

/**
 * The displayed table a row write acts on: `panelId`'s table for `path`, or
 * the active pane's, or the single pane's (a pane without an id follows the
 * active one). A write acts on the rows and coverage its table shows
 * (lib/reviewModels.ts), never on a cache entry that may not be what is
 * displayed; no displayed table means no write.
 */
const displayedModel = (panelId: string | undefined, path: string): ReviewModel | undefined =>
  reviewModel(panelId ?? useUi.getState().panels.active, path) ?? reviewModel(undefined, path);

/** `displayedModel` to write by: none while the rows are not those of the stop shown now. */
const writableModel = (panelId: string | undefined, path: string): ReviewModel | undefined => {
  const model = displayedModel(panelId, path);
  if (model === undefined) return undefined;
  if (!model.stop) {
    return isOnStop(panelId) && model.scope === useUi.getState().scope ? undefined : model;
  }
  const at = shownStop(panelId);
  return at !== null && isSameStop(model.stop, at) ? model : undefined;
};

/** What `model`'s rows show as reviewed: its coverage, or nothing while that is unknown. */
const shownCoverage = (model: ReviewModel): Coverage =>
  model.coverage.state === "ready" ? model.coverage.coverage : NO_COVERAGE;

/** `model`'s rows on `side` with a number in `bounds`, those folded away between them too. */
const rowsIn = (model: ReviewModel, side: Side, bounds: WriteBounds): DiffLine[] =>
  model.hunks.flatMap((hunk) =>
    (hunk.elsewhere?.rows ?? hunk.lines).filter((line) => {
      const n = side === "LEFT" ? line.oldNumber : line.newNumber;
      return n !== null && n >= bounds.start && n <= bounds.end;
    }),
  );

/** Sends `changes`, pinned to `model`'s revisions, scope and whitespace setting. */
const writeOn = async (
  model: ReviewModel,
  changes: MarkChange[],
  accepted?: (answer: MarkBatchResponse) => void,
): Promise<void> => {
  if (changes.length === 0) return;
  await batchSetMarks(changes, {
    ...(model.revs ? { expectedBase: model.revs.left, expectedHead: model.revs.right } : {}),
    ...(model.scope ? { scope: model.scope } : {}),
    ...(model.stop ? { mode: model.stop.ws } : {}),
    ...(accepted ? { accepted } : {}),
  });
};

/** Sends a toggle of `model`'s rows; what it marked may be the same edit as in other places. */
const writeToggle = async (
  model: ReviewModel,
  { on, changes }: ReturnType<typeof reviewWrite>,
): Promise<void> => {
  const { pr, scope } = useUi.getState();
  const { path, revs } = model;
  // Not in a stop: the walkthrough has its own stops for edits that repeat, and those others are
  // no part of this one.
  const noteMarked =
    pr !== null && on && revs && !model.stop
      ? offerSameEdits(pr, {
          scope: model.scope ?? scope,
          path,
          lines: changes,
          revs,
          mode: modeOf(useUi.getState()),
        })
      : undefined;
  await writeOn(model, changes, noteMarked);
};

/**
 * Toggles one line, or the selected range it belongs to (or a shift-click
 * extends), reviewed: the toggle rule over the range's lines to review, as
 * the rows show them (lib/reviewProgress.ts `reviewWrite`).
 */
export const toggleLineMark = async (
  path: string,
  side: Side,
  line: number,
  shiftKey = false,
  panelId?: string,
): Promise<void> => {
  flushActiveDrafts();
  if (!useUi.getState().pr) return;
  const model = writableModel(panelId, path);

  const { lineSelection } = useUi.getState();
  let start = line;
  let end = line;

  if (
    lineSelection &&
    lineSelection.path === path &&
    lineSelection.side === side &&
    inSelection(lineSelection, path, side, line)
  ) {
    const bounds = selectionBounds(lineSelection);
    start = bounds.start;
    end = bounds.end;
    clearLineSelection();
  } else if (shiftKey) {
    beginLineSelection(path, side, line, true, panelId);
    const sel = useUi.getState().lineSelection;
    if (sel && sel.path === path && sel.side === side) {
      const bounds = selectionBounds(sel);
      start = bounds.start;
      end = bounds.end;
    }
    clearLineSelection();
  } else {
    focusOn(side, line, path, panelId);
  }

  if (!model) return;
  const bounds = { start, end };
  const span = model.lineSpan
    ? model.lineSpan(side, bounds)
    : { rows: rowsIn(model, side, bounds), bounds: { [side]: bounds } };
  await writeToggle(
    model,
    reviewWrite(path, span.rows, { coverage: shownCoverage(model) }, span.bounds),
  );
};

/**
 * Marks or unmarks (`on`) a dragged range on one side of the displayed table:
 * the drag's intent, set where it started, over the range's lines to review.
 * `pinned` are the revisions the rows had when the drag started: if a push
 * replaced them before the drag ended, the dragged lines are not those rows
 * any more, and nothing is written.
 */
export const setRangeReviewed = async (
  path: string,
  side: Side,
  bounds: WriteBounds,
  on: boolean,
  panelId?: string,
  pinned?: { left: string; right: string },
): Promise<void> => {
  const model = writableModel(panelId, path);
  if (!model) return;
  if (pinned && (model.revs?.left !== pinned.left || model.revs?.right !== pinned.right)) return;
  const span = model.lineSpan
    ? model.lineSpan(side, bounds)
    : { rows: rowsIn(model, side, bounds), bounds: { [side]: bounds } };
  await writeOn(model, reviewWrite(path, span.rows, { intent: on }, span.bounds).changes);
};

/** Toggles a displayed hunk reviewed: the toggle rule over its lines to review. */
export const toggleHunkMark = async (
  path: string,
  hunk: DiffHunk,
  panelId?: string,
): Promise<void> => {
  flushActiveDrafts();
  if (!useUi.getState().pr) return;
  const model = writableModel(panelId, path);
  if (!model) return;
  await writeToggle(model, reviewWrite(path, hunk.lines, { coverage: shownCoverage(model) }));
};

/**
 * Has the other places with the same edit offered, for a mark that is made now: from here on, so
 * that a view left before the mark lands offers nothing. The mark's answer goes to what it returns.
 */
const offerSameEdits = (
  pr: PrLocated,
  mark: Pick<EditSource, "scope" | "path" | "lines" | "revs" | "mode">,
): ((answer: Pick<MarkBatchResponse, "transactionId" | "epoch">) => void) | undefined => {
  const session = getSessionFor(pr);
  const resolution = session === undefined ? "" : viewResolutionOf(session, mark.scope);
  if (session === undefined || resolution === "") return undefined;
  const source: EditSource = {
    ...mark,
    prKey: pr.locator,
    binding: captureWriteBinding(pr.locator),
    snapshotId: getNormalizedPin(pr),
    resolution,
    epoch: session.stamp.epoch,
    isMarked: false,
  };
  seekSameEdits(source);
  return ({ transactionId, epoch }) => {
    if (transactionId !== "" && epoch === source.epoch) noteSameEditsMarked(source);
  };
};

/**
 * Marks every place of `offer`, the one its button was drawn from: one write, which one Undo
 * takes back. Nothing is written while it is not what the page would offer now.
 */
export const markSameEdits = async (offer: SameEditOffer): Promise<void> => {
  const state = useUi.getState();
  const { pr } = state;
  if (pr === null || state.sameEdits.offer !== offer) return;
  const session = getSessionFor(pr);
  const {
    source,
    answer: { revs, same },
  } = offer;
  if (!isStillShown(source, state, session)) return;
  if (settledRevisionOf(session, pendingFor(pr)) !== offer.revision) return;
  dropSameEdits();
  try {
    await batchSetMarks(sameEditChanges(same), {
      scope: source.scope,
      expectedBase: revs.left,
      expectedHead: revs.right,
      mode: source.mode,
      accepted: ({ transactionId }, showUndo) => {
        if (transactionId === "") return;
        showUndo(`Marked ${plural(same.length, "place", "places")} reviewed`);
      },
    });
  } catch (error) {
    failureToast("Mark failed", error);
  }
};

/** Whether the folder on screen has a section for `path`: the filter may leave it out. */
const isInFolderShown = (path: string): boolean => {
  const { dir } = useUi.getState();
  return dir !== null && underDir(path, dir) && currentVisible().some((file) => file.path === path);
};

/**
 * Goes to a place with the same edit, at a line of it that is drawn; a file the open folder does
 * not show is opened by itself. Settles once the line is on screen.
 */
export const goToSameEdit = async (
  scope: string,
  { path, at: { side, line } }: SameEditPlace,
): Promise<void> => {
  await jump(
    () => ({
      kind: "diff",
      scope,
      path,
      target: { kind: "line", side, line },
      folderMode: isInFolderShown(path) ? "keep" : "single-file",
    }),
    { waitForAck: true },
  );
};

/**
 * Marks the changed lines of a changed-since-review snippet reviewed (spec §5.8), in one write
 * from wherever the panel is: `lines` are those it shows, drawn from the diff at `revs`. `since` is
 * the group's scope, `since:<oid>`; `path` is the file as that scope's diff lists it.
 */
export const markChangedSinceReviewed = async (
  since: string,
  path: string,
  lines: readonly DiffLine[],
  revs: DiffResponse["revs"],
): Promise<void> => {
  const pr = useUi.getState().pr;
  if (!pr) return;
  const { changes } = reviewWrite(path, lines, { intent: true });
  if (changes.length === 0) return;
  try {
    const res = await batchSetMarks(changes, {
      scope: since,
      expectedBase: revs.left,
      expectedHead: revs.right,
      // The snippet has them whole, whatever the setting is (`diffSnippetQuery`).
      linesMode: "shown",
    });
    if (res?.transactionId) offerUndo(pr, "Marked reviewed", res.transactionId);
  } catch (error) {
    failureToast("Mark failed", error);
  }
};

/**
 * Marks a renamed file reviewed (design 2026-10-01 §4): sends a name write at head.
 */
export const markRenameReviewed = async (headPath: string): Promise<void> => {
  const pr = useUi.getState().pr;
  if (!pr) return;
  const session = queryClient.getQueryData(sessionQuery(pr).queryKey);
  if (!session) return;
  try {
    const res = await batchSetMarks([], {
      scope: "head",
      names: [{ path: headPath }],
      expectedBase: session.base,
      expectedHead: session.head,
    });
    if (res?.transactionId) offerUndo(pr, "Marked reviewed", res.transactionId);
  } catch (error) {
    failureToast("Mark failed", error);
  }
};

export const toggleCurrentHunkReviewed = async (): Promise<void> => {
  const ui = useUi.getState();
  const { pr, path, focusLine, lineSelection } = ui;
  if (!pr || !path) return;
  // The command palette opens over anything, so it can ask for this while the lines are covered.
  if (isPageCovered(ui)) {
    sayNotOnPage();
    return;
  }

  if (lineSelection && lineSelection.path === path && lineSelection.anchor !== lineSelection.head) {
    await toggleLineMark(path, lineSelection.side, lineSelection.head, false);
    return;
  }

  const model = writableModel(undefined, path);
  if (!model || model.hunks.length === 0) return;

  let targetHunk: DiffHunk | undefined;
  if (focusLine) {
    const [side, lineStr] = focusLine.split(":");
    const lineNum = Number(lineStr);
    targetHunk = model.hunks.find((h: DiffHunk) =>
      h.lines.some(
        (l: DiffLine) =>
          (side === "LEFT" && l.oldNumber === lineNum) ||
          (side === "RIGHT" && l.newNumber === lineNum),
      ),
    );
  }
  // In a stop, the first with something of it: another stop's lines have hunks here too.
  targetHunk ??= model.hunks.find(
    ({ lines, elsewhere }) =>
      elsewhere === undefined && (!model.stop || lines.some((line) => isReviewLine(line))),
  );
  if (targetHunk) {
    await toggleHunkMark(path, targetHunk);
  }
};

/**
 * Takes the reviewer back to where an undone action happened (spec §7.2).
 * The server already resolved the place as the PR stands now — All changes
 * once the action's own scope no longer holds the file, the line re-mapped
 * and left out once it is gone — so this only goes there, through `jump()`.
 */
const jumpToUndoLocation = (pr: PrLocated, location: UndoLocation): void => {
  if (!isActive(pr)) return;
  const { path, side, line } = location;
  // Taken back from a stop, it is shown where it was marked: on the walkthrough's own page.
  if (useUi.getState().scope === location.scope && isWalking()) {
    if (goToUndone(path, side !== undefined && line !== undefined ? { side, line } : null)) return;
  }
  void jump(() => ({
    kind: "diff",
    scope: location.scope,
    path: location.path,
    target:
      location.side !== undefined && location.line !== undefined
        ? { kind: "line", side: location.side, line: location.line }
        : { kind: "file-start" },
  }));
};

/**
 * Opens a changed-since-review group in its since view (spec §5.8): the file
 * selected and the first listed row focused. `path` is the file as that scope
 * lists it (a rename's new path), when the snippet's diff has loaded.
 */
export const openChangedSince = (group: SinceGroup, path: string = group.path): void => {
  void jump(() => {
    closeSinceNotice();
    // The since view's own lines: a replayed view numbers them differently.
    const first = group.viewRows[0];
    return {
      kind: "diff",
      scope: group.since,
      path,
      target: first
        ? { kind: "line", side: first.side, line: first.start }
        : { kind: "file-start" },
    };
  });
};

/**
 * Opens a file in All changes from the changed-since-review notice.
 */
export const openChangedSinceHead = (path: string): void => {
  void jump(() => {
    closeSinceNotice();
    return {
      kind: "diff",
      scope: "head",
      path,
      target: { kind: "file-start" },
    };
  });
};

/**
 * Opens a moved-since-review witness's source at its since:R view.
 * Scrolls to the mapped line only when the client can map it — otherwise opens at the file.
 */
export const openSinceSource = (witness: MovedSinceReview): Promise<void> =>
  jump(() => {
    const pr = useUi.getState().pr;
    const session = getSession();
    const scope = `since:${witness.reviewedAt}`;
    const finish = (mappedLine: number | null): JumpDestination => ({
      kind: "diff",
      scope,
      path: witness.source.path,
      target:
        mappedLine !== null
          ? { kind: "line", side: "LEFT", line: mappedLine }
          : { kind: "file-start" },
    });
    const view =
      session?.ranges?.[scope] ??
      (pr
        ? queryClient.getQueryData(
            rangeViewQuery(
              pr,
              session?.snapshotId ?? "unbound",
              scope,
              session?.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown"),
            ).queryKey,
          )
        : undefined);
    if (!view) return finish(null);
    if (view.left === witness.reviewedAt) return finish(witness.source.startLine);
    if (!view.left || !pr) return finish(null);
    const leftRev = view.left;
    return fetchLineMap(
      pr,
      session?.snapshotId ?? "unbound",
      { rev: witness.reviewedAt, path: witness.source.path },
      { rev: leftRev, path: witness.source.path },
    ).then(
      (lineMap) => {
        if (lineMap.status === "same") return finish(witness.source.startLine);
        if (lineMap.status !== "absent") {
          return finish(mapLine(lineMap.hunks, witness.source.startLine));
        }
        return finish(null);
      },
      () => finish(null),
    );
  });

/**
 * Jumps to a note from anywhere: prefers staying in the CURRENTLY open
 * scope when that scope already shows the note's blob, falling back to
 * `resolved`'s scope only when the current one doesn't have it.
 */
export const jumpToNote = (note: NotePayload, options: { split?: boolean } = {}): void => {
  void jump(() => {
    if (!note.resolved) {
      toast("This note's line no longer exists in any known commit — it may still be stale");
      return null;
    }
    const session = getSession();
    const currentScope = useUi.getState().scope;
    const inCurrentScope = session
      ? filesInScope(session, currentScope).find((file) => file.blob === note.blobSha)
      : undefined;
    const { scope, path } = inCurrentScope
      ? { scope: currentScope, path: inCurrentScope.path }
      : note.resolved;
    useUi.setState({ notesPanelOpen: false });
    return {
      kind: "diff",
      scope,
      path,
      target: { kind: "line", side: note.side, line: note.line },
      folderMode: "single-file",
      split: options.split,
    };
  });
};

/**
 * The scope that shows the row an unfinished note was typed at as it read then: the open one if it
 * does. Null when none is known to. Which blob is on a diff's left only the diff says, so for a
 * left row (and a blob that wasn't known) it is asked for, in the open scope and All changes.
 */
const unfinishedNoteScope = (
  pr: PrTab,
  session: SessionWithRanges,
  { path, side, content }: UnfinishedPlace,
): string | null | Promise<string | null> => {
  const { scope: openScope, hideWhitespace } = useUi.getState();
  const holds = (scope: string): boolean => fileInScope(session, scope, path) !== null;
  if (side === "RIGHT" && !content.startsWith("commit:")) {
    return (
      [openScope, "head", ...session.commits.map(({ oid }) => oid)].find(
        (scope) => fileInScope(session, scope, path)?.blob === content,
      ) ?? null
    );
  }
  const reads = async (scope: string): Promise<boolean> => {
    const { files, revs } = await queryClient.ensureQueryData(
      // As the jump shows it.
      diffQuery(pr, session.snapshotId ?? "unbound", scope, path, FULL_CONTEXT, hideWhitespace),
    );
    const file = files.find((candidate) => candidate.displayPath === path);
    if (!file) return false;
    return rowsRead({ side, content }, file, { ...revs, leftCommit: file.leftCommit ?? null });
  };
  return (async () => {
    for (const scope of new Set([openScope, "head"].filter(holds))) {
      // oxlint-disable-next-line no-await-in-loop -- the second only if the first isn't it
      if (await reads(scope).catch(() => false)) return scope;
    }
    return null;
  })();
};

const unfinishedNoteLineGone = (path: string, line: number): void =>
  toast(
    `${path}:${line} isn't in this pull request's changes as it was when you wrote there. Your unsaved note is kept.`,
  );

/** Gives up a note form whose rows won't come: the diff it awaited shows others. */
export const dropAwaitedNoteForm = (): void => {
  const { noteForm, path } = useUi.getState();
  if (!noteForm?.awaitsRows) return;
  closeNoteForm();
  unfinishedNoteLineGone(noteForm.path ?? path ?? "", noteForm.line);
};

/** Goes to the line an unfinished note was typed at and opens its form; says so where it can't. */
const jumpToUnfinishedNote = (
  pr: PrTab,
  on: UnfinishedPlace,
  options: { split?: boolean } = {},
): void => {
  void jump(() => {
    const focus = claimDraftFocus(unfinishedNoteKey({ kind: "note", on }));
    const nav = currentNav();
    void nav?.done.then((outcome) =>
      focus.settled(outcome, `[data-panel-id="${activePanelId()}"]`),
    );
    const { path, side, line, content } = on;
    const goTo = (scope: string | null): JumpDestination | null => {
      // The reader has gone elsewhere while a diff was asked for.
      if (currentNav() !== nav) return null;
      if (scope === null) {
        unfinishedNoteLineGone(path, line);
        return null;
      }
      return {
        kind: "diff",
        scope,
        path,
        target: { kind: "line", side, line },
        widenContext: true,
        folderMode: "single-file",
        split: options.split,
        afterSelect: () => {
          useUi.setState(({ noteForm: open }) => ({
            // One the diff has open already stays as it is. Another surface's (a trace that search
            // covers) doesn't show here.
            noteForm:
              open !== null &&
              open.panelId === undefined &&
              open.side === side &&
              open.line === line &&
              open.content === content &&
              (open.path ?? path) === path
                ? open
                : { path, side, line, content, awaitsRows: true },
            composer: null,
            lineSelection: null,
          }));
          focus.opened();
        },
      };
    };
    const session = getSession();
    const scope = session ? unfinishedNoteScope(pr, session, on) : null;
    return scope instanceof Promise ? scope.then(goTo) : goTo(scope);
  });
};

/**
 * Jumps to a moved code location (source or target) in the current review scope.
 */
export const jumpToMoveLocation = (
  location: MoveLocation,
  side: Side,
  options: { split?: boolean } = {},
): void => {
  void jump(() => {
    if (useUi.getState().activeCommit !== null) {
      return {
        kind: "diff",
        path: location.path,
        target: { kind: "line", side, line: location.startLine },
        split: options.split,
      };
    }
    const session = getSession();
    const currentScope = useUi.getState().scope;
    const inScope = session
      ? (() => {
          const files = filesInScope(session, currentScope);
          if (side === "LEFT") {
            return (
              files.find((f) => f.status === "renamed" && f.oldPath === location.path) ??
              files.find(
                (f) =>
                  f.status !== "added" && (f.oldPath === location.path || f.path === location.path),
              ) ??
              files.find((f) => f.path === location.path)
            );
          }
          return (
            files.find((f) => f.status !== "removed" && f.path === location.path) ??
            files.find((f) => f.path === location.path)
          );
        })()
      : undefined;
    const targetPath = inScope?.path ?? location.path;
    return {
      kind: "diff",
      path: targetPath,
      target: { kind: "line", side, line: location.startLine },
      split: options.split,
    };
  });
};

/**
 * Jumps to a CI check annotation: only a view whose right side IS the head can
 * flash the head line directly; any other scope opens the file's start.
 */
export const jumpToAnnotation = (
  annotation: CheckAnnotationPayload,
  options: { split?: boolean } = {},
): void => {
  void jump(() => {
    const session = getSession();
    const currentScope = useUi.getState().scope;
    const targetPath = session
      ? pathAtScope(session, currentScope, annotation.path)
      : annotation.path;
    const { pr } = useUi.getState();
    const view =
      pr && session
        ? queryClient.getQueryData(
            checkAnnotationsQuery(pr, session.snapshotId ?? "unbound", currentScope).queryKey,
          )
        : undefined;
    const canFlash = Boolean(view && view.view === view.head);
    return {
      kind: "diff",
      path: targetPath,
      target: canFlash
        ? { kind: "line", side: "RIGHT", line: annotation.endLine }
        : { kind: "file-start" },
      split: options.split,
    };
  });
};

/**
 * Jumps to a dependency change item on the RIGHT side.
 */
export const jumpToDependencyItem = (item: DependencyChangeItem): void => {
  void jump(() => ({
    kind: "diff",
    path: item.path,
    target: { kind: "line", side: "RIGHT", line: item.line },
  }));
};

/* ---------------------------------------------------------------- blame */

/**
 * Every OTHER fixed overlay panel (Notes/Inbox share the same
 * top-right position, and nothing today closes one when another opens —
 * see NIT (d) on the Blame layer's review). Opening Blame from the gutter
 * is the first of these that's reachable from deep inside the diff itself
 * while any of the others might already be up, so it's the one that closes
 * its siblings rather than stacking on top of them; the pre-existing
 * Notes/Inbox mutual collision is untouched. Search stays open.
 */
const closeOtherPanels = (): void => {
  useUi.setState({ notesPanelOpen: false, inboxOpen: false });
};

/** Opens the Blame panel on a specific gutter line — the third line-actions
 * affordance beside Comment and Note. */
export const openBlame = (path: string, side: Side, line: number): void => {
  closeOtherPanels();
  useUi.setState({ blamePanelOpen: true, blameTarget: { path, side, line } });
};

/** Opens the Blame panel on just a file's history (the header's History
 * button) — no specific line, so the panel's blame section stays empty
 * until a gutter line is clicked. */
export const openFileHistory = (path: string): void => {
  closeOtherPanels();
  useUi.setState({ blamePanelOpen: true, blameTarget: { path, side: null, line: null } });
};

let blameClosedAt = 0;
export const closeBlame = (): void => {
  blameClosedAt = Date.now();
  useUi.setState({ blamePanelOpen: false });
};

/** The header History button: toggles closed if the panel is already open
 * (matching Notes/Search's own toggle buttons — a plain "always open" click
 * handler made a second click on an already-open panel look like a no-op). */
export const toggleFileHistory = (path: string): void => {
  const { blamePanelOpen, blameTarget } = useUi.getState();
  if (blamePanelOpen && blameTarget?.line === null && blameTarget?.path === path) {
    closeBlame();
    return;
  }
  if (Date.now() - blameClosedAt < 100 && blameTarget?.line === null) {
    return;
  }
  openFileHistory(path);
};

/**
 * Clicking a commit in the Blame panel (the blamed line's own commit, or a
 * row in the file history list): a commit that IS part of this PR switches to
 * the exact same scope a rail click would. A commit outside the PR has no
 * scope to switch to — the panel renders that case as a plain
 * `github.com/.../commit/<oid>` link instead of calling this, so this is a
 * no-op if `oid` isn't one of the PR's own commits (defensive only; the panel
 * already only wires this up for in-PR commits).
 *
 * The switch keeps the file the user is on, so they see this line's file at
 * that commit (when the file isn't in that commit at all, the commit's memory
 * applies — see `resolvePanels`).
 */
export const jumpToBlameCommit = (oid: string): void => {
  const session = getSession();
  if (!sessionHasCommit(session, oid)) return;
  switchScope(oid);
};

/** A comment's line on head, or its file's start without one. */
const pendingCommentDestination = (
  path: string,
  side: Side,
  line: number | null,
): Extract<JumpDestination, { kind: "diff" }> => ({
  kind: "diff",
  scope: "head",
  path,
  target: line === null ? { kind: "file-start" } : { kind: "line", side, line },
  folderMode: "single-file",
});

/**
 * Jumps to a pending comment from the ReviewBar drawer: opens the file in
 * single-file view at head scope and focuses+flashes its line.
 */
export const jumpToPendingComment = (path: string, side: Side, line: number): void => {
  void jump(() => {
    useUi.setState({ drawerOpen: false });
    return pendingCommentDestination(path, side, line);
  });
};

/**
 * Discards an unsent draft by key, closing any open composer targeting it and
 * offering a one-click Undo toast so accidental discards are recoverable.
 */
export const discardDraft = (key: string, options?: { silent?: boolean }): void => {
  const state = useUi.getState();
  const previousText = state.drafts[key];
  const previousMeta = state.draftMeta[key];
  const pr = state.pr;
  const prTab = pr ? pr.locator : null;
  const parsed = parseDraftKey(key);
  const closedComposer =
    parsed?.kind === "line" && state.composer && composerDraftKey(state.composer) === parsed.key
      ? state.composer
      : null;
  const closedFileComposer =
    parsed?.kind === "file" && state.fileComposerPath !== null ? state.fileComposerPath : null;
  const closedReplyTo =
    parsed?.kind === "reply" && state.replyTo === parsed.threadId ? state.replyTo : null;
  const closedInboxReplyTo =
    parsed?.kind === "reply" && state.inboxReplyTo === parsed.threadId ? state.inboxReplyTo : null;

  clearMountedDraftDom(key, prTab);
  saveDraft(key, "");
  if (parsed) {
    useUi.setState((current) => {
      if (parsed.kind === "line") {
        const c = current.composer;
        if (c && composerDraftKey(c) === parsed.key) {
          return { composer: null, lineSelection: null };
        }
      } else if (parsed.kind === "file") {
        if (current.fileComposerPath !== null) return { fileComposerPath: null };
      } else if (parsed.kind === "reply") {
        const patch: Partial<UiState> = {};
        if (current.replyTo === parsed.threadId) patch.replyTo = null;
        if (current.inboxReplyTo === parsed.threadId) patch.inboxReplyTo = null;
        if (Object.keys(patch).length > 0) return patch;
      }
      return {};
    });
  }
  if (previousText && !options?.silent) {
    if (pr) {
      offerClientUndoToast({
        prKey: pr.locator,
        text: "Draft discarded",
        token: bumpUndoIntentToken(),
        targetKey: `draft:${key}`,
        run: () => {
          // A comment's editor comes back with its text; asked for here, it takes the focus.
          if (parsed?.kind === "edit" && isActive(pr)) {
            const focus = claimDraftFocus(key);
            focus.opened();
            focus.settled("landed", "body");
          }
          // An upload it waited for may have ended since, with no draft to end in.
          const text = withoutDeadUploads(previousText);
          saveDraftFor(pr, key, text, previousMeta);
          restoreMountedDraftDom(key, text, prTab);
          if (isActive(pr)) {
            useUi.setState((current) => ({
              ...(closedComposer && current.composer === null ? { composer: closedComposer } : {}),
              ...(closedFileComposer && current.fileComposerPath === null
                ? { fileComposerPath: closedFileComposer }
                : {}),
              ...(closedReplyTo && current.replyTo === null ? { replyTo: closedReplyTo } : {}),
              ...(closedInboxReplyTo && current.inboxReplyTo === null
                ? { inboxReplyTo: closedInboxReplyTo }
                : {}),
            }));
          }
          toast("Draft restored");
          return Promise.resolve();
        },
      });
    } else {
      toast("Draft discarded");
    }
  }
};

/**
 * Reopens a saved line/range draft inline in the current diff view (single-file
 * or folder view), using its blob-mapped coordinates when placed in another scope
 * or jumping back to its authoring scope when unplaceable in the current view.
 */
export const resumeLineDraft = (
  placedOrDraft: PlacedLineDraft | LineDraftEntry,
  currentFilePath?: string,
  panelId?: string,
): void => {
  if (!("draft" in placedOrDraft)) {
    const draft = placedOrDraft;
    const session = getSession();
    const { scope } = useUi.getState();
    if (
      draft.meta?.scope &&
      draft.meta.scope !== scope &&
      session &&
      (draft.meta.scope === "head" ||
        knownScopes(session).has(draft.meta.scope) ||
        Boolean(rangeViewOf(session, draft.meta.scope)))
    ) {
      jumpToDraft(draft);
      return;
    }
    const effectivePath = currentFilePath || draft.path;
    if (effectivePath) loadLargeDiff(effectivePath);
    useUi.setState((state) => {
      let panels = state.panels;
      let path = effectivePath || state.path;
      let dir = state.dir;

      if (panelId && state.panels.active !== panelId) {
        panels = activatePanel(panels, panelId);
        const panel = panels.panels.find((p) => p.id === panelId);
        if (panel) {
          if (effectivePath) panels = setSection(panels, panelId, effectivePath);
          path = effectivePath || panel.path;
          dir = panel.dir;
        }
      } else if (effectivePath && state.path !== effectivePath && state.dir !== null) {
        panels = setSection(panels, panels.active, effectivePath);
        path = effectivePath;
      }

      return {
        panels,
        path,
        dir,
        focusLine: `${draft.side}:${draft.line}`,
        composer: {
          path: effectivePath,
          side: draft.side,
          line: draft.line,
          ...(draft.startLine !== undefined ? { startLine: draft.startLine } : {}),
          ...(draft.startSide !== undefined ? { startSide: draft.startSide } : {}),
          ...(draft.meta?.rightStartLine !== undefined
            ? { rightStartLine: draft.meta.rightStartLine }
            : {}),
          ...(draft.meta?.leftEndLine !== undefined ? { leftEndLine: draft.meta.leftEndLine } : {}),
          ...(draft.meta?.revs !== undefined ? { revs: draft.meta.revs } : {}),
          draftKey: draft.key,
        },
        lineSelection:
          draft.startLine !== undefined &&
          (draft.startSide === undefined || draft.startSide === draft.side)
            ? { path: effectivePath, side: draft.side, anchor: draft.startLine, head: draft.line }
            : null,
        noteForm: null,
      };
    });
    pinCurrentPlace(draft.key);
    return;
  }

  const placed = placedOrDraft;
  const draft = placed.draft;
  const effectivePath = currentFilePath || draft.path;
  if (effectivePath) loadLargeDiff(effectivePath);
  useUi.setState((state) => {
    let panels = state.panels;
    let path = effectivePath || state.path;
    let dir = state.dir;

    if (panelId && state.panels.active !== panelId) {
      panels = activatePanel(panels, panelId);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        if (effectivePath) panels = setSection(panels, panelId, effectivePath);
        path = effectivePath || panel.path;
        dir = panel.dir;
      }
    } else if (effectivePath && state.path !== effectivePath && state.dir !== null) {
      panels = setSection(panels, panels.active, effectivePath);
      path = effectivePath;
    }

    const startLine = placed.startLine ?? undefined;
    return {
      panels,
      path,
      dir,
      focusLine: `${placed.side}:${placed.line}`,
      composer: {
        path: effectivePath,
        side: placed.side,
        line: placed.line,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(placed.startSide !== undefined ? { startSide: placed.startSide } : {}),
        ...(placed.rightStartLine !== undefined ? { rightStartLine: placed.rightStartLine } : {}),
        ...(placed.leftEndLine !== undefined ? { leftEndLine: placed.leftEndLine } : {}),
        draftKey: draft.key,
      },
      lineSelection:
        startLine !== undefined &&
        (placed.startSide === undefined || placed.startSide === placed.side)
          ? { path: effectivePath, side: placed.side, anchor: startLine, head: placed.line }
          : null,
      noteForm: null,
    };
  });
  pinCurrentPlace(draft.key);
};

/**
 * Resolves a `(scope, path)` pair where `rawPath` exists, honoring `meta.scope`
 * when the draft records its authoring scope so lines match their original blobs.
 */
const resolveDraftDestinationScope = (
  rawPath: string,
  meta?: DraftMeta,
): { scope: string; path: string } => {
  const session = getSession();
  const { scope } = useUi.getState();
  if (!session || !rawPath) return { scope, path: rawPath };
  if (
    meta?.scope &&
    (meta.scope === "head" ||
      knownScopes(session).has(meta.scope) ||
      Boolean(rangeViewOf(session, meta.scope)))
  ) {
    const inAuthorScope = filesInScope(session, meta.scope);
    if (inAuthorScope.length === 0 || inAuthorScope.some((file) => file.path === rawPath)) {
      return { scope: meta.scope, path: rawPath };
    }
    const mappedInAuthorScope = resolveDraftScopePath(rawPath, session, meta.scope, meta);
    if (inAuthorScope.some((file) => file.path === mappedInAuthorScope)) {
      return { scope: meta.scope, path: mappedInAuthorScope };
    }
  }
  if (filesInScope(session, scope).some((file) => file.path === rawPath)) {
    return { scope, path: rawPath };
  }
  if (session.headFiles.some((file) => file.path === rawPath)) {
    return { scope: "head", path: rawPath };
  }
  const commitWithExactPath = session.commits.find((commit) =>
    commit.files?.some((file) => file.path === rawPath),
  );
  if (commitWithExactPath) {
    return { scope: commitWithExactPath.oid, path: rawPath };
  }
  const mappedInCurrent = resolveDraftScopePath(rawPath, session, scope, meta);
  if (filesInScope(session, scope).some((file) => file.path === mappedInCurrent)) {
    return { scope, path: mappedInCurrent };
  }
  const mappedInHead = resolveDraftScopePath(rawPath, session, "head", meta);
  if (session.headFiles.some((file) => file.path === mappedInHead)) {
    return { scope: "head", path: mappedInHead };
  }
  return { scope, path: rawPath };
};

/**
 * Navigates from any surface (FilePane draft badge, ReviewBar unsent-draft row)
 * straight to an unsent draft via the unified `jump()` executor and opens its composer.
 */
export const jumpToDraft = (target: ResolvedDraft | DraftEntry): void => {
  const entry = "entry" in target ? target.entry : target;
  void jump(() => {
    const wasDrawerOpen = useUi.getState().drawerOpen;
    useUi.setState({ drawerOpen: false });
    if (entry.kind === "conversation") {
      focusConversationReply();
      return null;
    }
    const focus = claimDraftFocus(
      entry.kind === "posting-edit" ? editDraftKey(entry.commentId) : entry.key,
    );
    void currentNav()?.done.then((outcome) =>
      focus.settled(outcome, `[data-panel-id="${activePanelId()}"]`),
    );
    switch (entry.kind) {
      case "line": {
        const { scope: targetScope, path: targetPath } = resolveDraftDestinationScope(
          entry.path,
          entry.meta,
        );
        const openComposerAtTarget = (): void => {
          useUi.setState({
            composer: {
              path: targetPath || entry.path,
              side: entry.side,
              line: entry.line,
              ...(entry.startLine !== undefined ? { startLine: entry.startLine } : {}),
              ...(entry.startSide !== undefined ? { startSide: entry.startSide } : {}),
              ...(entry.meta?.rightStartLine !== undefined
                ? { rightStartLine: entry.meta.rightStartLine }
                : {}),
              ...(entry.meta?.leftEndLine !== undefined
                ? { leftEndLine: entry.meta.leftEndLine }
                : {}),
              ...(entry.meta?.revs !== undefined ? { revs: entry.meta.revs } : {}),
              draftKey: entry.key,
            },
            focusLine: `${entry.side}:${entry.line}`,
            lineSelection:
              entry.startLine !== undefined &&
              (entry.startSide === undefined || entry.startSide === entry.side)
                ? { path: targetPath, side: entry.side, anchor: entry.startLine, head: entry.line }
                : null,
            noteForm: null,
          });
          focus.opened();
        };
        if (!targetPath) {
          navMutate(() => {
            switchScope(targetScope);
            openComposerAtTarget();
          });
          return null;
        }
        return {
          kind: "diff",
          scope: targetScope,
          path: targetPath,
          folderMode: wasDrawerOpen ? "single-file" : "keep",
          widenContext: true,
          target: { kind: "line", side: entry.side, line: entry.line },
          afterSelect: openComposerAtTarget,
        };
      }
      case "file": {
        const { scope: targetScope, path: targetPath } = resolveDraftDestinationScope(
          entry.path,
          entry.meta,
        );
        if (!targetPath) {
          openFileComposer(entry.path);
          focus.opened();
          return null;
        }
        return {
          kind: "diff",
          scope: targetScope,
          path: targetPath,
          folderMode: wasDrawerOpen ? "single-file" : "keep",
          target: { kind: "file-start" },
          afterSelect: () => {
            openFileComposer(targetPath);
            focus.opened();
          },
        };
      }
      case "reply": {
        const pr = useUi.getState().pr;
        const thread = pr
          ? getReviewFor(pr)?.threads.find((candidate) => candidate.id === entry.threadId)
          : undefined;
        if (!thread) return null;
        const dest = resolveThreadJump(thread);
        const openReply = (): void => {
          useUi.setState({ replyTo: thread.id });
          focus.opened();
        };
        if (!dest) {
          openReply();
          return null;
        }
        return dest.kind === "diff" ? { ...dest, afterSelect: openReply } : dest;
      }
      case "edit":
      case "posting-edit": {
        const pr = useUi.getState().pr;
        const review = pr ? getReviewFor(pr) : undefined;
        const comment = review
          ? findEditableCommentTarget(entry.commentId, review, undefined, "head")
          : null;
        // A refused edit opens on its comment while that is still queued; once posted, the
        // unsent-drafts row offers only Copy and Discard.
        if (entry.kind === "posting-edit") {
          if (!pr || !comment?.viewerCanUpdate) return null;
          saveDraftFor(pr, editDraftKey(entry.commentId), entry.text);
        }
        const thread = review?.threads.find((candidate) =>
          candidate.comments.some((c) => c.id === entry.commentId),
        );
        if (thread) {
          const dest = resolveThreadJump(thread);
          return dest?.kind === "diff" ? { ...dest, afterSelect: focus.opened } : dest;
        }
        const row = overviewRows(review?.conversation ?? [], review?.timeline ?? []).find(
          (candidate) =>
            (candidate.kind === "comment" ? candidate.comment.id : candidate.event.id) ===
            entry.commentId,
        );
        if (!pr || !row) {
          setInspectorTab("convo");
          return null;
        }
        // A claim of its own: this jump ends where the reveal, the navigation from here on, starts.
        const editFocus = claimDraftFocus(editDraftKey(entry.commentId));
        setInspectorTab("convo", { focus: false });
        conversationFind.revealItem({ locator: pr.locator, item: overviewItem(row), spec: null });
        void currentNav()?.done.then((outcome) =>
          editFocus.settled(outcome, "[data-conversation-pane]"),
        );
      }
    }
    return null;
  });
};

/**
 * Jumps to the anchor of a failed line comment and reopens its composer with the kept draft.
 * `revs` are the revisions its line is numbered in (`ComposerTarget.revs`): the rows shown now
 * may be another head's.
 */
export const jumpToFailedLineComment = async (
  pr: PrTab,
  scope: string,
  path: string,
  side: Side,
  line: number,
  startLine?: number,
  startSide?: Side,
  rightStartLine?: number,
  draftKey?: string,
  revs?: DraftRevs,
  leftEndLine?: number,
): Promise<void> => {
  const wasActive = isActive(pr);
  if (!wasActive) openTab(pr);
  await jump(
    () => {
      useUi.setState({ drawerOpen: false });
      let targetScope = scope || "head";
      const session = getSessionFor(pr);
      if (session && !isFetchedScope(targetScope) && !knownScopes(session).has(targetScope)) {
        toast(`Commit ${targetScope.slice(0, 7)} is no longer in this PR — showing All changes`);
        targetScope = "head";
      }
      const finish = (): JumpDestination | null => {
        const openComposerAtTarget = (): void => {
          useUi.setState({
            composer: {
              path,
              side,
              line,
              ...(startLine !== undefined ? { startLine } : {}),
              ...(startSide !== undefined ? { startSide } : {}),
              ...(rightStartLine !== undefined ? { rightStartLine } : {}),
              ...(leftEndLine !== undefined ? { leftEndLine } : {}),
              ...(draftKey !== undefined ? { draftKey } : {}),
              ...(revs !== undefined ? { revs } : {}),
            },
            focusLine: `${side}:${line}`,
            lineSelection:
              startLine !== undefined && (startSide === undefined || startSide === side)
                ? { path, side, anchor: startLine, head: line }
                : null,
            noteForm: null,
          });
        };
        if (!path) {
          navMutate(() => {
            switchScope(targetScope);
            openComposerAtTarget();
          });
          return null;
        }
        return {
          kind: "diff",
          scope: targetScope,
          path,
          folderMode: "single-file",
          target: { kind: "line", side, line },
          afterSelect: openComposerAtTarget,
        };
      };
      if (isFetchedScope(targetScope) && session && !rangeViewOf(session, targetScope)) {
        switchScope(targetScope, { claimActivePanel: true });
        const snapshotId = session.snapshotId ?? "unbound";
        const ws = session.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
        return queryClient
          .fetchQuery({
            ...rangeViewQuery(pr, snapshotId, targetScope, ws),
            staleTime: 0,
          })
          .then(
            (payload) => {
              viewLanded(pr, targetScope, payload);
              return finish();
            },
            () => finish(),
          );
      }
      return finish();
    },
    { record: wasActive },
  );
};

/**
 * Jumps to the file of a failed file comment and reopens its file composer with the kept draft.
 */
export const jumpToFailedFileComment = (pr: PrTab, path: string): void => {
  const wasActive = isActive(pr);
  if (!wasActive) openTab(pr);
  void jump(
    () => {
      useUi.setState({ drawerOpen: false });
      if (!path) {
        switchScope("head");
        openFileComposer(path);
        return null;
      }
      return {
        kind: "diff",
        scope: "head",
        path,
        folderMode: "single-file",
        target: { kind: "file-start" },
        afterSelect: () => openFileComposer(path),
      };
    },
    { record: wasActive },
  );
};

/**
 * Jumps to a search result, leaving search open: `repo` hits outside the diff open as a blob
 * snapshot at `revs.right`; diff hits open in `scope`, widening context
 * transiently for `context` and `repo` rows.
 */
export const jumpToSearchResult = (
  result: SearchResult,
  {
    scope,
    revs,
    split = false,
  }: { scope: string; revs: { left: string; right: string }; split?: boolean },
): void => {
  void jump(() => {
    if (result.kind === "repo" && result.inDiff !== true) {
      return { kind: "blob", scope, path: result.path, rev: revs.right, line: result.line };
    }
    return {
      kind: "diff",
      scope,
      path: result.path,
      target: { kind: "line", side: result.side ?? "RIGHT", line: result.line },
      widenContext: result.kind === "context" || result.kind === "repo",
      split,
    };
  });
};

/**
 * Jumps to a symbol's line in the current scope (§2).
 */
export const jumpToSymbolLine = (
  path: string,
  side: Side,
  line: number,
  options: { split?: boolean; widenContext?: boolean } = {},
): void => {
  void jump(() => ({
    kind: "diff",
    path,
    target: { kind: "line", side, line },
    widenContext: options.widenContext,
    split: options.split,
  }));
};

/**
 * Jumps to a definition candidate (`GET definition`, spec §4) through `jump()`
 * so Back (`g`) returns to the caller whether it lands in the diff or a blob snapshot.
 *
 * `rev` is the revision the candidate was found at, and its `line` a line
 * of that revision. `surface` says where the lookup started:
 * - `commit` (a commit tab): a file the commit changes lands in its diff,
 *   any other opens at `rev`.
 * - `blob` (a file at a revision): unless `rev` is the revision the view's
 *   scope shows on its right, the file opens at `rev` — the diff shows
 *   another revision of it, whose lines can differ.
 * - `diff`: lands in the scope's diff, or at `rev` when outside it.
 */
export const jumpToDefinition = (
  candidate: DefinitionCandidate,
  {
    scope = useUi.getState().scope,
    rev,
    side = "RIGHT",
    split = false,
    surface = "diff",
  }: {
    scope?: string;
    rev?: string;
    side?: Side;
    split?: boolean;
    surface?: "diff" | "blob" | "commit";
  } = {},
): void => {
  void jump(() => {
    const activeCommit = useUi.getState().activeCommit;
    if (activeCommit !== null) {
      const at = rev ?? activeCommit.oid;
      const detail = cachedCommitDetail(
        commitTabScope(activeCommit),
        activeCommit.repoPath,
        activeCommit.oid,
        activeCommit.parent ?? "first",
      );
      const inCommitFile =
        surface !== "blob" || at === activeCommit.oid
          ? detail?.files.find((f) =>
              side === "LEFT"
                ? f.oldPath === candidate.path || f.path === candidate.path
                : f.path === candidate.path,
            )
          : undefined;
      const inCommitDiff =
        (surface !== "blob" || at === activeCommit.oid) &&
        (candidate.prStatus !== "none" || inCommitFile !== undefined);
      if (!inCommitDiff || split) {
        return { kind: "blob", path: candidate.path, rev: at, line: candidate.line };
      }
      return {
        kind: "diff",
        path: inCommitFile?.path ?? candidate.path,
        target: { kind: "line", side, line: candidate.line },
        widenContext: true,
      };
    }
    const session = getSession();
    if (surface === "blob" && rev && session) {
      const shown = scopeRevs(session, scope).head;
      if (rev !== shown && !(rev === "head" && shown === session.head)) {
        return { kind: "blob", scope, path: candidate.path, rev, line: candidate.line };
      }
    }
    const inScope = session
      ? filesInScope(session, scope).find((f) =>
          side === "LEFT"
            ? f.oldPath === candidate.path || f.path === candidate.path
            : f.path === candidate.path,
        )
      : undefined;
    const inDiff = candidate.prStatus !== "none" || inScope !== undefined;
    if (!inDiff && rev) {
      return { kind: "blob", scope, path: candidate.path, rev, line: candidate.line };
    }
    const targetPath = inScope?.path ?? candidate.path;
    return {
      kind: "diff",
      scope,
      path: targetPath,
      target: { kind: "line", side, line: candidate.line },
      widenContext: true,
      split,
    };
  });
};

/* ----------------------------------------------------------- review inbox */

/**
 * The view a thread jump opens by default: changes since the commented
 * version for an outdated thread; for a live one, the view GitHub numbers its
 * line in — the PR diff AS OF an earlier PR commit it was posted at (the
 * range from the first PR commit through it, see src/commitAnchor.ts), else
 * head. Never `originalCommit`'s own diff: that commit is only the PR head
 * when the comment was written, and often never touched the file.
 */
const threadScope = (thread: ReviewThreadPayload, session: SessionPayload | undefined): string => {
  if (thread.isOutdated) {
    return canCompareSinceOriginalCommit(thread, session)
      ? formatScope({ kind: "since", oid: thread.originalCommit })
      : "head";
  }
  const anchor = session ? anchorSource(thread, session) : null;
  const first = session?.commits[0]?.oid;
  if (
    anchor?.side !== "RIGHT" ||
    anchor.rev === session?.head ||
    !first ||
    !sessionHasCommit(session, anchor.rev)
  ) {
    return "head";
  }
  return anchor.rev === first ? first : formatScope({ kind: "range", from: first, to: anchor.rev });
};

/**
 * A thread jump: opens `options.scope` (else `threadScope`) and lands on the
 * row that view's diff draws the thread's card on (`ThreadLanding` in DiffPane), so
 * the jump and the card never disagree; a FILE thread has no row and opens
 * at its file's start.
 */
const resolveThreadJump = (
  thread: ReviewThreadPayload,
  options: { split?: boolean; scope?: string } = {},
): JumpDestination | null => {
  const isFile = thread.subjectType === "FILE";
  if (!isFile && !thread.isOutdated && thread.line === null) {
    toast("This thread has no line anchor — nothing to jump to");
    return null;
  }
  const session = getSession();
  // The jump is to read this thread: it must not land on a collapsed summary.
  expandThread(thread.id);
  const scope = options.scope ?? threadScope(thread, session);
  return {
    kind: "diff",
    scope,
    path: session && scope !== "head" ? pathAtScope(session, scope, thread.path) : thread.path,
    target: isFile ? { kind: "file-start" } : { kind: "thread", id: thread.id },
    thread: thread.id,
    widenContext: true,
    folderMode: "single-file",
    split: options.split,
  };
};

/**
 * Jumps from the review inbox or conversation to a thread's anchor in the diff.
 */
export const jumpToThread = (
  thread: ReviewThreadPayload,
  options: { split?: boolean; scope?: string } = {},
): void => {
  void jump(() => resolveThreadJump(thread, options));
};

/** Goes to a thread as it is now, or to its line or file, saying so, once it has gone. */
const openThreadResult = (
  pr: PrTab,
  found: ReviewThreadPayload,
  options: { split?: boolean },
): void => {
  const review = getReviewFor(pr);
  const thread = review ? review.threads.find(({ id }) => id === found.id) : found;
  if (thread) {
    jumpToThread(thread, options);
    return;
  }
  const line = found.subjectType === "FILE" ? null : found.line;
  toast(
    `That thread is no longer on this pull request — showing its ${line === null ? "file" : "line"}`,
  );
  void jump(() => ({
    ...pendingCommentDestination(found.path, found.side, line),
    split: options.split,
  }));
};

/** Whether a draft's own place is still there to open; without it only its text is left. */
const draftPlaceExists = (entry: DraftEntry, review: ReviewPayload | undefined): boolean => {
  switch (entry.kind) {
    case "reply":
      return review?.threads.some(({ id }) => id === entry.threadId) ?? false;
    case "edit":
    case "posting-edit": {
      const target =
        review && findEditableCommentTarget(entry.commentId, review, undefined, "head");
      if (!target?.viewerCanUpdate) return false;
      return target.kind !== "review" || (target.body !== "" && sessionOffers("reviewEdits"));
    }
    default:
      return true;
  }
};

/**
 * Goes to where a discussion result's text lives. The search stays open and keeps the focus, save
 * where a draft's editor takes it. `split` is for what the diff shows: threads and notes, saved or not.
 */
export const openDiscussionResult = (
  { source: { target } }: DiscussionRow,
  spec: SearchQuerySpec,
  options: { split?: boolean } = {},
): void => {
  const { pr } = useUi.getState();
  if (!pr) return;
  // An artifact result still waiting for its list is superseded, wherever this one goes.
  clearArtifactsOpenKey();
  switch (target.kind) {
    case "conversation":
      setInspectorTab("convo", { focus: false });
      conversationFind.revealItem({ locator: pr.locator, item: target.item, spec });
      return;
    case "thread":
      openThreadResult(pr, target.thread, options);
      return;
    case "note":
      jumpToNote(target.note, options);
      return;
    case "unfinished-note":
      jumpToUnfinishedNote(pr, target.on, options);
      return;
    case "draft": {
      const { entry } = target.draft;
      if (draftPlaceExists(entry, getReviewFor(pr))) {
        jumpToDraft(entry);
        return;
      }
      readerChose();
      // The Inbox lists the unsent drafts where there is no review drawer.
      if (sessionOffers("batchedReview")) openReviewDrawer({ draft: entry.key });
      else setInspectorTab("inbox");
      return;
    }
    case "review-body":
      readerChose();
      openReviewDrawer("review-body");
      return;
    case "artifact": {
      const request = openArtifact(target.key, target.fingerprint);
      artifactFind.reveal({
        locator: pr.locator,
        id: target.fingerprint,
        to: artifactPlaceOf(target),
        spec,
        // The one owner of what was asked: given up, it opens no artifact later either.
        cancelled: () => clearArtifactsOpenKey(request),
      });
      return;
    }
  }
};

/** Jumps to the exclusive `since:<originalCommit>` scope comparing the commented revision to HEAD. */
export const jumpToChangesSince = (
  thread: ReviewThreadPayload,
  options: { split?: boolean } = {},
): void => {
  void jump(() =>
    resolveThreadJump(
      thread,
      thread.originalCommit
        ? { ...options, scope: formatScope({ kind: "since", oid: thread.originalCommit }) }
        : options,
    ),
  );
};

/** Jumps directly to the historical commit the comment was drafted against. */
export const jumpToOriginalCommit = (
  thread: ReviewThreadPayload,
  options: { split?: boolean } = {},
): void => {
  void jump(() => {
    if (!thread.originalCommit) return resolveThreadJump(thread, options);
    const session = getSession();
    const commit = lastTouchingCommit(session, thread.originalCommit, thread.path);
    const targetScope = commit ? commit.oid : thread.originalCommit;
    return resolveThreadJump(thread, { ...options, scope: targetScope });
  });
};

/**
 * Jumps to the thread of a failed reply and reopens the reply box with the kept draft.
 */
export const jumpToFailedReply = async (
  pr: PrTab,
  threadId: string,
  fallback?: { path: string; side?: Side; line?: number },
): Promise<void> => {
  const wasActive = isActive(pr);
  if (!wasActive) openTab(pr);
  await jump(
    () => {
      useUi.setState({ drawerOpen: false });
      const finish = (review: ReviewPayload | undefined): JumpDestination | null => {
        const thread = review?.threads.find((t) => t.id === threadId);
        if (thread) {
          const dest = resolveThreadJump(thread);
          if (!dest) {
            useUi.setState({ replyTo: threadId });
            return null;
          }
          return dest.kind === "diff"
            ? { ...dest, afterSelect: () => useUi.setState({ replyTo: threadId }) }
            : dest;
        }
        if (fallback?.path && fallback?.line !== undefined) {
          toast("That thread is no longer on this pull request — showing its line");
          return pendingCommentDestination(fallback.path, fallback.side ?? "RIGHT", fallback.line);
        }
        toast("That thread is no longer on this pull request");
        return null;
      };
      const cached = getReviewFor(pr);
      if (cached) return finish(cached);
      return ensureActing(pr)
        .then(() => queryClient.fetchQuery({ ...reviewQuery(pr), staleTime: 0 }))
        .then(
          () => finish(getReviewFor(pr)),
          () => finish(undefined),
        );
    },
    { record: wasActive },
  );
};

/**
 * Opens the conversation pane for a failed conversation comment and focuses its composer.
 */
export const jumpToFailedConversationComment = (pr: PrTab): void => {
  if (!isActive(pr)) openTab(pr);
  focusConversationReply();
};

/**
 * Moves the inbox cursor off `thread` to the next unresolved thread in queue
 * order (the design's one non-negotiable trick). Resolving calls it as the
 * request is sent, never when GitHub answers: a resolve round-trip takes
 * seconds, and moving the cursor then would pull the reader off whatever
 * thread they went to meanwhile. Only moves a cursor still on `thread`, on
 * the PR it belongs to, so a reader who already left is never moved.
 */
const advanceInboxPast = (pr: PrLocated, thread: ReviewThreadPayload): void => {
  if (!isActive(pr)) return;
  const { inboxCursor, inboxFilter } = useUi.getState();
  if (inboxCursor !== thread.id) return;
  const threads = getReviewFor(pr)?.threads;
  const filter = inboxFilterInForce(inboxFilter, sessionOffers("batchedReview"));
  setInboxCursor(nextUnresolvedAfter(inboxItems(threads, filter), thread));
};

/** A failed inbox gesture's Show: back to the thread in the inbox, on its PR's tab, with a filter that lists it. */
const showInInbox = (pr: PrTab, threadId: string): void => {
  if (!isActive(pr)) openTab(pr);
  setInspectorTab("inbox");
  // A thread the cache no longer holds can't be checked against the
  // filter, so "all" — the one filter certain to list it.
  const thread = getReviewFor(pr)?.threads.find((entry) => entry.id === threadId);
  const filter = inboxFilterInForce(useUi.getState().inboxFilter, sessionOffers("batchedReview"));
  if (!thread || !matchesFilter(thread, filter)) setInboxFilter("all");
  setInboxCursor(threadId);
};

const showInInboxAction = (pr: PrTab, threadId: string): ToastAction => ({
  label: "Show",
  run: () => showInInbox(pr, threadId),
});

/**
 * The inbox's resolve: moves the cursor on and sends the request in one
 * synchronous step, then leaves the cursor alone whatever GitHub answers. A
 * failure flips the thread back (optimistic rollback) and toasts with a way
 * back to it. Holds `resolveKey`, shared with `setThreadResolved`, so the
 * diff view's Resolve button and the inbox's are one mutation — and while
 * that key is held (a resolve or unresolve of this thread still in flight)
 * nothing is sent AND the cursor stays, since `runExclusive` skips the body.
 */
const sendInboxResolve = (
  pr: PrTab,
  thread: ReviewThreadPayload,
  binding?: WriteBinding,
): Promise<void> => resolveThreadWithUndo(pr, thread.id, { inboxThread: thread, binding });

/** Resolves a thread from the inbox, moving the cursor to the next unresolved thread at once. */
export const resolveThreadFromInbox = (thread: ReviewThreadPayload): Promise<void> =>
  sendInboxResolve(activePr(), thread);

/**
 * A failed inbox reply's Show: back to the thread in the inbox, with its
 * composer reopened on the kept text. "Done" types nothing, so there is no
 * draft to reopen and only the thread comes back.
 */
const showFailedReplyInInbox = (pr: PrTab, threadId: string): void => {
  showInInbox(pr, threadId);
  if (useUi.getState().drafts[replyDraftKey(threadId)]) setInboxReplyOpen(threadId, true);
};

/**
 * The inbox's reply, optionally resolving in the same gesture ("Reply &
 * resolve", and "Done" with a canned body). Resolving moves the cursor on at
 * click, like a plain resolve; the resolve request only runs once the reply
 * succeeded, and sending it moves the cursor again if the reader stepped
 * back onto the thread meanwhile. A failed reply keeps its text as the
 * thread's draft, and its toast's Show returns to the thread with the
 * composer reopened on it. Offline, the reply lands in the server's outbox but
 * resolving needs GitHub (no outbox) — it is SKIPPED with one honest toast
 * rather than letting the 503's offline toast stomp the "saved locally" one,
 * which would read as the reply having failed. Answers the REPLY's outcome.
 */
const replyFromInboxOn = (
  pr: PrTab,
  thread: ReviewThreadPayload,
  body: string,
  options: { resolve?: boolean },
): Promise<CommentOutcome> =>
  replyWithOptionalResolveOn(pr, thread, body, {
    resolve: options.resolve,
    onBeforeReply: () => advanceInboxPast(pr, thread),
    showFailedReply: () => showFailedReplyInInbox(pr, thread.id),
    offlineAction: showInInboxAction(pr, thread.id),
    resolveStep: (binding) => sendInboxResolve(pr, thread, binding),
  });

/**
 * Single-flighted per thread as ONE gesture — this is the exact bug the user
 * reported: two rapid "Done" clicks used to post two "Done" replies. The whole
 * reply(+resolve) pair rides one key, so the second click gets the first's
 * promise and issues nothing. Shares `replyKey` with the diff view's reply box:
 * one reply per thread, whichever surface asked for it.
 */
export const replyToThreadFromInbox = (
  thread: ReviewThreadPayload,
  body: string,
  options: { resolve?: boolean } = {},
): Promise<CommentOutcome> => {
  // Captured at entry (house origin-PR pattern): by the time the reply has
  // been awaited the user may have switched tabs, and the follow-up resolve
  // must still target the PR this gesture started on.
  const pr = activePr();
  return runExclusive(replyKey(thread.id), () => replyFromInboxOn(pr, thread, body, options));
};

/* ------------------------------------------------------------ whole-PR ops */

/**
 * How long a refresh will wait out this repo's finishing history fetch, and how
 * often it looks. The clone route is served from memory, so the poll is cheap;
 * the ceiling exists because that fetch is one negotiation for a whole
 * repository's history and the honest answer past it is "ask again".
 */
const FINISHER_POLL_MS = 1_000;
const FINISHER_MAX_WAIT_MS = 10 * 60_000;

/** What a refresh blocked by the closing `--unshallow` says. Exported for tests. */
export const CLONE_BUSY_REFRESH_TOAST =
  "This repo's history download is finishing — the refresh will run as soon as it's done";
/** …and what it says if that fetch is still going when patience runs out. */
export const CLONE_BUSY_GAVE_UP_TOAST =
  "This repo's history download is still using the clone — refresh again in a moment, or stop the download in Settings → Storage";

/**
 * Waits for `repo`'s finishing fetch to end, answering whether the caller should
 * go ahead. Every read lands in the shared clone cache, so the header chip and
 * the Blame banner follow the same download this is waiting on.
 *
 * Anything that is not "still finishing" means go: `full` (it finished),
 * `shallow` (it was stopped), a 404 for a clone evicted meanwhile, a 503 on a
 * server with no downloads at all. The one false answer is the timeout.
 */
const waitOutFinisher = async (host: string | undefined, repo: string): Promise<boolean> => {
  const deadline = Date.now() + FINISHER_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, FINISHER_POLL_MS));
    const clone = await fetchCloneState(hostReadScope(host), repo).catch(() => null);
    if (!clone) return true;
    if (!(clone.state === "deepening" && clone.finishing)) return true;
  }
  return false;
};

/** The toast a manual refresh shows while it runs. */
const REFRESHING_TOAST = "Refreshing…";

export const refreshPr = async (
  pr: PrTab,
  retryWhenBusy = true,
  options?: { quiet?: boolean },
): Promise<void> => {
  if (!options?.quiet) toast(REFRESHING_TOAST);
  const client = queryClient;
  let refreshed: SessionPayload | undefined;
  try {
    refreshed = await runSessionRefresh(client, pr, () =>
      apiContent<SessionPayload>(prUrl(pr, "/refresh"), { method: "POST" }),
    );
  } catch (error) {
    // `clone_busy` is neither offline nor a failure: nothing was attempted,
    // because this repo's history download is in its closing fetch and holds the
    // clone. "Refresh failed" was wrong on both counts — nothing failed, and the
    // very same request works the moment that fetch ends. So say what is
    // happening, and run it then, once.
    if (isCloneBusyError(error) && retryWhenBusy) {
      if (!options?.quiet) toast(CLONE_BUSY_REFRESH_TOAST);
      if (pr.repoPath !== undefined && (await waitOutFinisher(pr.host, pr.repoPath))) {
        return refreshPr(pr, false, options);
      }
      if (!options?.quiet) toast(CLONE_BUSY_GAVE_UP_TOAST);
      return;
    }
    // Offline (the server refuses to rebuild a session it can't fetch) or a
    // real failure — either way the current session stays usable as-is.
    failureToast("Refresh failed", error);
    return;
  }
  if (refreshed === undefined) return;
  const statusRead = client.invalidateQueries({ queryKey: statusKey(pr) });
  const checksRead = refreshed.refreshedChecks
    ? adoptRefreshChecks(client, pr, refreshed.refreshedChecks)
    : client.invalidateQueries({ queryKey: checksQuery(pr).queryKey, exact: true });
  // Join only already-mounted reads invalidated by this refresh. Later mounts
  // own their own loading state and do not extend the refresh operation.
  const mountedReads = client.refetchQueries(
    {
      type: "active",
      fetchStatus: "fetching",
      predicate: (query) => keyPr(query.queryKey) === queryPrKey(pr) && query.state.isInvalidated,
    },
    { cancelRefetch: false },
  );
  // The selection fixup reads and writes the ACTIVE tab's state; if the user
  // switched tabs mid-refresh, the refreshed PR's own boot/selection logic
  // will validate its path when its tab is next active. It needs only the
  // session and UI state, so it runs before the reads below rather than after.
  if (isActive(pr)) {
    // First, so the file fixup below runs against the scope the reader lands on.
    leaveDroppedCommitScope(refreshed);
    const { path: currentPath } = useUi.getState();
    const path = fileEntry(currentPath) ? currentPath : (currentVisible()[0]?.path ?? null);
    if (path !== currentPath) setActivePanelPath(path);
    if (path) expandAncestors(path);
    // Scope memory outlives the session it was recorded against, so a rebuild
    // that threw commits away (a force-push) — or that dropped the cached range
    // views, as every refresh does — must not leave entries no scope switch can
    // ever reach again.
    pruneScopeMemory(refreshed);
  }
  // Every read below answers from the rebuilt session, and none waits on
  // another's answer, so they run together: the refresh takes as long as the
  // slowest, not their sum. The review read must follow the rebuild — before
  // the swap the server answers it from the old session's cached payload.
  const [commentsError] = await Promise.all([
    // A failed review read keeps the loaded threads and is reported.
    ensureActing(pr)
      .then(() => client.fetchQuery({ ...reviewQuery(pr), staleTime: 0 }))
      .then(
        (): null => null,
        (error: unknown): Error => (error instanceof Error ? error : new Error(String(error))),
      ),
    statusRead,
    checksRead,
    mountedReads,
    markRefreshSeen(pr),
    client.invalidateQueries({ queryKey: identityPrefix() }),
    client.resetQueries({
      queryKey: diffPrefix(pr, refreshed.snapshotId ?? "unbound"),
      predicate: (query) => query.state.status === "error",
    }),
  ]);
  if (commentsError) {
    toast(`Refresh failed: ${commentsError.message}`);
  } else if (!options?.quiet) {
    // "Up to date" says the least: a toast that came up during the refresh — a
    // commit scope it dropped, a carry-over — stays.
    const shown = useUi.getState().toast?.message;
    if (shown === undefined || shown === REFRESHING_TOAST || shown === CLONE_BUSY_REFRESH_TOAST) {
      toast("Up to date");
    }
  }
};

/**
 * An explicit Refresh is "I've seen it" — advance the tab watermark too
 * (design §4.3). The server's own refresh route just reset the poller's
 * baseline (and cleared its event ring, see `Poller.track`'s doc) to this
 * exact rebuild, so its activity read alone is the
 * authoritative updatedAt/headOid to mark seen — reading it spends no `gh`
 * call (in-memory poller state) and avoids needing `updatedAt` threaded
 * through `SessionPayload` just for this one comparison. Best-effort: a
 * failure here just leaves the previous mark, worth at most one stale dot.
 */
const markRefreshSeen = async (pr: PrLocated): Promise<void> => {
  try {
    const key = pr.locator;
    const entry = await readActivityOf(key);
    // Wall-clock "now" is correct here (unlike PrTabs.tsx's cached-query
    // case): `entry` was JUST fetched by the dedicated call above, so there
    // is no staleness gap between what's shown and `seenAt`.
    if (entry) {
      markSeen(key, {
        seenAt: new Date().toISOString(),
        updatedAt: entry.updatedAt,
        headOid: entry.headOid,
      });
    }
  } catch {
    // best-effort; see above.
  }
};

/** A whole-PR rebuild: one at a time per PR (the header button stays disabled
 * meanwhile), and a second click can't kick off a competing rebuild. Accepts
 * an optional pinned `target` from components that already hold their `pr`. */
export const refresh = (target?: PrTab): Promise<void> => {
  const pr = target ?? activeTab();
  return runExclusive(refreshKey(pr), () => refreshPr(pr, true));
};

/**
 * Fetches this PR's FAILED thread-placement lookups again — the unplaced
 * block's "Retry", for the line map or context rows a blip (or a restarted
 * server) lost. Single-flighted per PR like every other gesture here: the
 * button lives in a live region that re-renders as results land, so a
 * double-click would otherwise fire a second round of requests. Successful
 * ranges are left alone, so nothing already
 * on a row leaves it.
 */
export const retryThreadPlacement = (): Promise<void> => {
  const pr = activePr();
  return runExclusive(placementRetryKey(pr), () =>
    queryClient.resetQueries({
      predicate: (query) =>
        keyPr(query.queryKey) === queryPrKey(pr) &&
        query.meta?.placement === true &&
        query.state.status === "error",
    }),
  );
};

/**
 * The latest review-body save asked for each PR writer (`<pr>\0<draft key>`), until it settles:
 * the same text asked again shares its request, whose outcome is that text's; a failed save keeps
 * its text as the writer's unsaved body only while it is still the latest asked, and no newer text
 * was stored.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- registry: the latest body save per PR writer
const latestBodySave = new Map<string, { body: string; promise: Promise<void> }>();

/**
 * Saves the pending review's overall body (creating the review if needed).
 *
 * `ref` pins the target PR for callers that decided WHICH review they were
 * editing earlier than they were able to save it — an attachment upload
 * settling after the user switched PRs would otherwise resolve `activePr()`
 * late and write the body onto the wrong pending review. The single-flight
 * key is derived from that same resolved PR, so a pinned save and a live one
 * only share a key when they really are the same review.
 *
 * `binding` sends such a deferred save under the binding its decision was made
 * under (an attachment's paste: `AttachmentOrigin.binding`), as every write of
 * that gesture went; a live save begins its own. Rebound since (another user
 * acting, or the same user re-authenticated: either ends the binding), it is
 * not sent, and the server refuses it as `rebound` if it was. A refused or
 * failed save keeps the body as its user's unsaved review body for the PR
 * (`reviewBodyDraftKey`), which the review drawer shows when that user acts
 * again; a save that lands drops the writer's copy.
 */
export const setReviewBody = (
  body: string,
  ref?: PrRefPayload,
  binding?: WriteBinding,
): Promise<void> => {
  const pr = ref === undefined ? activePr() : writableTarget(ref);
  // Everything about the save is fixed when it is asked for, never once a save ahead of it
  // settles: who it is saved as, the binding it is sent under, the unsaved copy it owns.
  const writer = binding === undefined ? (actingOf(pr)?.identityKey ?? null) : binding.identityKey;
  const draftKey = reviewBodyDraftKey(writer);
  const saveKey = `${pr.locator}\0${draftKey}`;
  const latest = latestBodySave.get(saveKey);
  if (latest?.body === body) return latest.promise;
  const gesture = binding ?? beginWriteGesture(pr);
  // The unsaved copy as the save is asked (one restored from storage, or one an earlier failure
  // left): once this save lands, it is moot. Text stored after this is newer, and stays.
  const unsavedWhenAsked = draftOf(pr, draftKey);
  const promise = runQueued(reviewBodyKey(pr), async () => {
    try {
      await mutateReview(
        pr,
        (operation) =>
          post<ReviewPayload>(
            withOperation(prUrl(pr, "/review/body"), operation),
            { body },
            operation.binding,
          ),
        undefined,
        undefined,
        { kind: "pending-body", id: `temporary-review:${crypto.randomUUID()}`, body },
        gesture,
      );
      forgetSentDraft(pr, draftKey, body, unsavedWhenAsked);
    } catch (error) {
      // As above: text stored since is newer. None stored is no text to protect.
      const stored = draftOf(pr, draftKey);
      const untouched = stored === undefined || stored === unsavedWhenAsked;
      if (untouched && latestBodySave.get(saveKey)?.body === body) {
        saveDraftFor(pr, draftKey, body);
      }
      failureToast("Saving the review body failed", error);
    }
  });
  const entry = { body, promise };
  latestBodySave.set(saveKey, entry);
  const forget = (): void => {
    if (latestBodySave.get(saveKey) === entry) latestBodySave.delete(saveKey);
  };
  void promise.then(forget, forget);
  return promise;
};

/**
 * Submitting is the least recoverable duplicate of all — a second APPROVE
 * posts a second review to GitHub — so, like every other mutation here, it's
 * keyed per PR. `submitReview` rejects rather than toasting (the ReviewBar owns
 * its error text), and the deduped second call rejects/resolves identically.
 */
export const submitReview = (event: SubmitEvent, body: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(submitKey(pr), async () => {
    const client = queryClient;
    const base = client.getQueryData(reviewQuery(pr).queryKey) ?? {
      pending: null,
      threads: [],
      conversation: [],
      timeline: [],
    };
    let result: SubmitResult = {};
    const submittedAs = actingOf(pr)?.identityKey ?? null;
    await runReviewMutation(
      client,
      pr,
      { kind: "finish-review", discard: false },
      (binding) =>
        settledReviewWrite(
          pr,
          async (operation) => {
            result = await post<SubmitResult>(
              withOperation(prUrl(pr, "/review/submit"), operation),
              { event, body },
              operation.binding,
            );
            return { ...base, ...(result.receipt ? { receipt: result.receipt } : {}) };
          },
          acknowledgedReview,
          binding,
        ),
      "review:submit",
    );
    // Only the body it submitted: one written meanwhile (or another account's) is kept.
    forgetSentDraft(pr, reviewBodyDraftKey(submittedAs), body);
    toast(`Review submitted (${result.state?.toLowerCase() ?? "ok"})`);
    if (isActive(pr)) useUi.setState({ drawerOpen: false });
    await runExclusive(refreshKey(pr), () => refreshPr(pr, true, { quiet: true }));
  });
};

/**
 * Discards the pending review — every unsubmitted comment with it. `body` is the overall comment
 * shown as it was discarded: only that unsaved body is dropped, never one written meanwhile.
 */
export const discardReview = (body = ""): Promise<void> => {
  const pr = activePr();
  return runExclusive(discardKey(pr), async () => {
    // The discard answers the review as the identity it was sent as; drafts are
    // only judged against it while that identity still acts for the PR.
    const sentAs = actingOf(pr)?.identityKey ?? null;
    const review = await mutateReview(
      pr,
      (operation) =>
        send<ReviewPayload>(
          "DELETE",
          withOperation(prUrl(pr, "/review"), operation),
          undefined,
          operation.binding,
        ),
      undefined,
      undefined,
      { kind: "finish-review", discard: true },
    );
    forgetSentDraft(pr, reviewBodyDraftKey(sentAs), body);
    if (isActive(pr) && sentAs === (actingOf(pr)?.identityKey ?? null)) {
      const { drafts, draftMeta } = useUi.getState();
      // Acknowledged with no review, nothing judges the drafts here: the review read next does.
      const orphans = draftUpkeep(
        drafts,
        draftMeta,
        reviewOfWrite(review) ?? undefined,
        sentAs,
      ).orphaned;
      for (const key of orphans) clearMountedDraftDom(key, pr.locator);
      if (orphans.length > 0) clearDrafts(orphans);
    }
    toast("Pending review discarded");
  });
};

/* --------------------------------------------------------------- view ops */

export const cycleContext = (): void => {
  // Cycles from whatever is on screen, and drops any jump-imposed widening:
  // pressing `x` is the user stating a preference, which is exactly what
  // `contextOverride` is not.
  const state = useUi.getState();
  const next = nextContext(effectiveContext(state));
  useUi.setState({
    context: next,
    contextOverride: null,
  });
  if (state.pr) {
    const session = queryClient.getQueryData(sessionQuery(state.pr).queryKey);
    const snapshotId = session?.snapshotId ?? "unbound";
    if (state.dir !== null) {
      if (next < 100000) {
        void fetchBulkDiff(state.pr, snapshotId, state.scope, next, state.hideWhitespace);
      }
    } else if (state.path && next < 100000) {
      prefetchFullDiff(state.pr, snapshotId, state.scope, state.path, state.hideWhitespace);
    }
  }
};

export const toggleView = (): void => {
  setView(useUi.getState().view === "unified" ? "split" : "unified");
};

export const toggleWhitespace = (): void => {
  void setHideWhitespace(!useUi.getState().hideWhitespace);
};

export const toggleWrap = (): void => {
  setWrap(!useUi.getState().wrap);
};

const activeDiffSurfaceTarget = (): { panelId?: string; path: string | null } => {
  const state = useUi.getState();
  if (state.activeCommit) {
    return {
      panelId: COMMIT_MAIN_PANEL_ID,
      path: panelModelPath(COMMIT_MAIN_PANEL_ID) ?? state.activeCommit.path ?? null,
    };
  }
  return { panelId: undefined, path: state.path };
};

export const toggleFocusedRowSymbolFold = (): boolean => {
  const state = useUi.getState();
  const { panelId, path } = activeDiffSurfaceTarget();
  if ((!state.pr && !state.activeCommit) || !path) return false;

  const cachedSymbols = cachedActiveFileSymbols(state, path);
  const newOutline = cachedSymbols?.newOutline ?? null;

  const activeEl =
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const domFoldRow = activeEl?.closest<HTMLElement>("[data-fold-symbol-id]");
  const domSymbolId = domFoldRow?.getAttribute("data-fold-symbol-id");
  if (domSymbolId) {
    const rowPath =
      domFoldRow?.closest<HTMLElement>("[data-section-path]")?.getAttribute("data-section-path") ||
      path;
    toggleSymbolFold(rowPath, domSymbolId, newOutline);
    return true;
  }

  const { focusLine } = state;
  if (!focusLine) return false;
  const [side, lineStr] = focusLine.split(":");
  const lineNum = Number(lineStr);
  if (!Number.isFinite(lineNum)) return false;

  const model = displayedModel(panelId, path);
  if (model?.foldsByRightLine && model.foldsByRightLine.size > 0) {
    let rightLine: number | null = side === "RIGHT" ? lineNum : null;
    if (rightLine === null) {
      for (const hunk of model.hunks) {
        const matched = hunk.lines.find(
          (l: DiffLine) => l.oldNumber === lineNum && l.newNumber !== null,
        );
        if (matched?.newNumber != null) {
          rightLine = matched.newNumber;
          break;
        }
      }
    }
    if (rightLine !== null) {
      const fold = model.foldsByRightLine.get(rightLine);
      if (fold) {
        toggleSymbolFold(path, fold.symbolId, newOutline);
        return true;
      }
    }
  }

  return false;
};

export const toggleFocusedHunkSymbol = (): void => {
  if (toggleFocusedRowSymbolFold()) return;
  const state = useUi.getState();
  const { panelId, path } = activeDiffSurfaceTarget();
  const { focusLine, symbolView } = state;
  if ((!state.pr && !state.activeCommit) || !path) return;

  const model = displayedModel(panelId, path);
  if (!model || model.hunks.length === 0) return;

  let targetHunk: DiffHunk | undefined;
  if (focusLine) {
    const [side, lineStr] = focusLine.split(":");
    const lineNum = Number(lineStr);
    targetHunk = model.hunks.find((h: DiffHunk) =>
      h.lines.some(
        (l: DiffLine) =>
          (side === "LEFT" && l.oldNumber === lineNum) ||
          (side === "RIGHT" && l.newNumber === lineNum),
      ),
    );
  }
  targetHunk ??= model.hunks.find(({ elsewhere }) => elsewhere === undefined);
  if (!targetHunk) return;

  const cachedSymbols = cachedActiveFileSymbols(state, path);
  const oldOutline = cachedSymbols?.oldOutline ?? null;
  const newOutline = cachedSymbols?.newOutline ?? null;
  if (!newOutline) return;

  const displayedIds =
    model.splicedSymbolIds && model.splicedSymbolIds.size > 0 ? model.splicedSymbolIds : undefined;
  const fileSymbolView = symbolView[path];
  const fallbackExpandedIds =
    fileSymbolView &&
    (!fileSymbolView.blob || !newOutline.blob || fileSymbolView.blob === newOutline.blob)
      ? fileSymbolView.expanded
      : [];
  const activeIds = new Set([...fallbackExpandedIds, ...(displayedIds ?? [])]);
  const expandedSymbols = [...activeIds].flatMap((id) => {
    const sym = findOutlineSymbol(newOutline, id);
    return sym ? [sym] : [];
  });

  const labelPaths = hunkLabel(oldOutline, newOutline, targetHunk.lines);
  const targetSymbolId = pickFocusedHunkSymbolId({
    hunk: targetHunk,
    labelPaths,
    newOutline,
    expandedSymbols,
    focusLine,
    baseHunks: model.hunks,
    correspondence: oldOutline && newOutline ? correspond(oldOutline, newOutline) : null,
    pinnedLineKeys: model.pinnedLineKeys,
  });
  if (!targetSymbolId) return;

  toggleExpandedSymbol(path, targetSymbolId, newOutline, displayedIds);
};

export { acknowledgeMergeOperation };
