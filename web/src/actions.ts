// The imperative flows of the app: every server mutation, plus the selection
// logic that ties them together. Ported behavior-for-behavior from the
// pre-React app; server data lives in the react-query cache and UI state in
// the zustand store, so these are plain functions rather than hooks.

import type {
  AttachmentPayload,
  CheckAnnotationPayload,
  CheckAnnotationsPayload,
  CommentMode,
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
  MergeRequestBody,
  MergeResultPayload,
  MoveLocation,
  OpenPrResult,
  PrActivityPayload,
  PrChecksPayload,
  PrIdentity,
  PrRefPayload,
  RangeViewPayload,
  ReactionContent,
  ReviewPayload,
  ReviewThreadPayload,
  ReviewedBulkResult,
  ReviewedResult,
  ReviewSummary,
  SearchResult,
  SessionPayload,
  Side,
  SubmitEvent,
  SubmitResult,
  SyncStatusPayload,
  UndoLocation,
  UndoResult,
  UndoTop,
  ChangedSinceReviewEntry,
  DiffHunk,
  DiffLine,
  DiffResponse,
  MarkBatchResponse,
  MarkChange,
  MarksPayload,
  MovedSinceReview,
  WhitespaceMode,
  DependencyChangeItem,
  DescriptionPatchBody,
  DescriptionPatchResult,
  DescriptionPayload,
} from "@purr/api-types";
import { commentModes } from "@purr/api-types";
import { prCommitOf } from "@purr/scope";

import { isCancelledError, type Query } from "@tanstack/react-query";
import { ApiError, api, isCloneBusyError, isOfflineError, post, send } from "./api.ts";
import { encodeBase64 } from "./lib/attachments.ts";
import { modeGen, modeOf } from "./lib/whitespaceMode.ts";
import { onNewCarryOver } from "./lib/carryOver.ts";
import { bumpUndoIntentToken, getUndoIntentToken } from "./lib/undoToken.ts";
import { CONTEXT_STEPS, nextContext } from "./lib/diff.ts";
import { directoryOf, filesInScope, flatFileOrder, visibleFiles } from "./lib/files.ts";
import { filesUnderDir, underDir } from "./lib/folderView.ts";
import { inboxItems, nextUnresolvedAfter } from "./lib/inbox.ts";
import {
  assigneeKey,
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
  reviewerAddKey,
  reviewerKey,
  runExclusive,
  submitKey,
} from "./lib/inflight.ts";
import { mapLine } from "./lib/lineMap.ts";
import {
  MERGING_IN_BACKGROUND,
  autoMergeDisabledToast,
  removedFromQueueToast,
  autoMergeEnabledToast,
  mergeWhenReadyToast,
  mergeFailed,
} from "./lib/mergeCopy.ts";
import { threadAnchorLine } from "./lib/threads.ts";
import {
  headPathOf,
  lastTouchingCommit,
  pathAtScope,
  type BlobRef,
} from "./lib/threadPlacement.ts";
import { toggleReactionInPayload, viewerHasReaction } from "./lib/reactions.ts";
import { withPatchedReviewers } from "./lib/reviewBuckets.ts";
import {
  extendScopeTo,
  fetchedScopeQuery,
  formatScope,
  isFetchedScope,
  leftCommitOf,
  parseScope,
  rangeViewOf,
  scopeRevs,
  sinceScopeOf,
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
  checkAnnotationsKey,
  checkAnnotationsPrefix,
  checksKey,
  fetchBulkDiff,
  fetchCloneState,
  fetchLineMap,
  fetchReview,
  invalidatePlacementFetches,
  settleReviewMountedReads,
  marksPrefix,
  lineMapKey,
  marksKey,
  diffKey,
  SNIPPET_CONTEXT,
  mergeBoxKey,
  movedSinceReviewKey,
  notesKey,
  excerptPrefix,
  prefetchFullDiff,
  prKey as prQueryKey,
  prPath,
  adoptServerSession,
  cachedSession,
  rangeViewFailed,
  rangeViewKey,
  rangeViewQuery,
  retryFailedPlacementFetches,
  reviewKey,
  prKey as queryPrKey,
  sessionKey,
  statusKey,
  invalidateMarks,
} from "./queries.ts";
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
import { need, needAll } from "./lib/reviewReads.ts";
import { busy, enqueue, setWaitingForServer } from "./lib/reviewQueue.ts";
import { epochOf } from "./lib/reviewOwners.ts";
import { queryClient } from "./queryClient.ts";
import {
  acknowledgeMergeOperation,
  rememberSubmitted,
  settleMergeOperation,
} from "./lib/mergeOperations.ts";
import { inSelection, selectionBounds } from "./lib/lineSelection.ts";
import { reviewModel, type ReviewModel } from "./lib/reviewModels.ts";
import {
  NO_COVERAGE,
  countsForReview,
  reviewWrite,
  type Coverage,
  type WriteBounds,
} from "./lib/reviewProgress.ts";
import type { Place } from "./lib/visitList.ts";
import { capturePlace, recordVisit } from "./navRegistry.ts";
import {
  beginNav,
  currentNav,
  endNav,
  isCurrent,
  navMutate,
  openRequest,
  openRequestOf,
  type AckOutcome,
  type NavTx,
} from "./navTransaction.ts";
import { activePanelPath, panelAnchors } from "./lib/panels.ts";
import {
  adoptPanelLayout,
  beginLineSelection,
  clearLineSelection,
  closeNoteForm,
  closeSinceNotice,
  conversationDraftKey,
  dismissToast,
  dismissToastFor,
  effectiveContext,
  expandThread,
  fileDraftKey,
  focusConversationReply,
  focusOn,
  lineDraftKey,
  loadLargeDiff,
  markSeen,
  onTabClose,
  openBlobPanel,
  openFileComposer,
  openSinceNotice,
  openSplitPanel,
  openTab,
  openTabBackground,
  prTabKey,
  replyDraftKey,
  setActivePanelLocation,
  setActivePanelPath,
  setPanelLocation,
  setInboxCursor,
  setHideWhitespace,
  setView,
  setWrap,
  toast,
  type ToastAction,
  useUi,
  type CommitTab,
  type UiState,
} from "./store.ts";

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * Every action here mutates the PR that is active when the action STARTS;
 * none run without one. Async actions capture this ref at entry and key all
 * their cache writes by it — the user can switch tabs while a request is in
 * flight, and a continuation must never write the old PR's data under the
 * new PR's key.
 */
const activePr = (): PrRefPayload => {
  const pr = useUi.getState().pr;
  if (!pr) throw new Error("no PR open");
  return pr;
};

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
const isActive = (ref: PrRefPayload): boolean => {
  const pr = useUi.getState().pr;
  return pr !== null && prTabKey(pr) === prTabKey(ref);
};

const prUrl = (ref: PrRefPayload, tail: string): string => `${prPath(ref)}${tail}`;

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
  isOfflineError(error) ? OFFLINE_TOAST : `${prefix}: ${message(error)}`;

export const failureToast = (prefix: string, error: unknown, action?: ToastAction): void => {
  toast(failureText(prefix, error), action);
};

/**
 * Uploads one pasted/dropped attachment, returning its hosted URL. Scoped to
 * the open PR's repo, which GitHub requires for a user-attachment upload.
 * Throws — the caller (useAttachmentPaste) owns the placeholder cleanup and
 * the toast, since it must undo its own text edit.
 */
export const uploadAttachment = async (file: File, repo?: string): Promise<string> => {
  const pr = useUi.getState().pr;
  const targetRepo = repo ?? (pr ? `${pr.owner}/${pr.repo}` : null);
  if (!targetRepo) throw new Error("no pull request is open");
  const data = encodeBase64(await file.arrayBuffer());
  const payload = await post<AttachmentPayload>("/api/attachments", {
    repo: targetRepo,
    name: file.name,
    contentType: file.type,
    data,
  });
  return payload.url;
};

/** The PR description as GitHub last told us, written into the cached session. */
const setSessionBody = (pr: PrRefPayload, body: string): void => {
  queryClient.setQueryData(sessionKey(pr), (old: SessionWithRanges | undefined) =>
    old ? { ...old, pr: { ...old.pr, body } } : old,
  );
};

/**
 * Reads the pull request description body from GitHub and updates the session cache.
 */
export const getPrDescription = async (): Promise<string> => {
  const pr = activePr();
  const res = await api<DescriptionPayload>(prUrl(pr, "/review/description"));
  setSessionBody(pr, res.body);
  return res.body;
};

export type UpdatePrDescriptionResult = { ok: true } | { ok: false; conflict?: string };

/**
 * Updates the pull request description body.
 */
export const updatePrDescription = async (
  body: string,
  base?: string,
): Promise<UpdatePrDescriptionResult> => {
  const pr = activePr();
  try {
    const payload: DescriptionPatchBody = {
      body,
      ...(base !== undefined ? { base } : {}),
    };
    await send<DescriptionPatchResult>("PATCH", prUrl(pr, "/review/description"), payload);
    setSessionBody(pr, body);
    toast("PR description updated");
    return { ok: true };
  } catch (error) {
    if (error instanceof ApiError && error.code === "description-changed") {
      const current = typeof error.payload?.current === "string" ? error.payload.current : "";
      setSessionBody(pr, current);
      return { ok: false, conflict: current };
    }
    failureToast("Couldn't update PR description", error);
    return { ok: false };
  }
};

/** The session as readers see it: the stored payload plus its cached views (never stored together). */
const getSessionFor = (ref: PrRefPayload): SessionWithRanges | undefined =>
  cachedSession(queryClient, ref);

const getSession = (): SessionWithRanges | undefined => {
  const pr = useUi.getState().pr;
  return pr ? getSessionFor(pr) : undefined;
};

/** The open PR's composed session (payload plus loaded views), as read now. */
export const getSessionNow = getSession;

/**
 * How many times each PR's review cache has been written, ever. Every write goes
 * through `setReviewFor`, so this counts them all: optimistic patches, adopted
 * server payloads, and post-refresh/submit refetches alike.
 *
 * It exists because a mutation's response is a WHOLE review snapshot, taken
 * server-side when that mutation ran — not a patch. The in-flight registry
 * serialises duplicates of one key, but two DIFFERENT mutations (a comment and a
 * resolve, say) legitimately run at once and both end by writing this one cache
 * entry, so the slower response silently reverts the faster one: post a comment
 * on a slow connection, resolve a thread while it is in flight, and the thread
 * pops back open when the comment's older snapshot lands last. That also defeats
 * `patchThreadResolved`'s surgical rollback — the SUCCESS path was clobbering
 * exactly what the failure path was written to protect.
 */
const reviewWrites = new Map<string, number>();

/** The PR's review-cache write count — captured before a request, checked after. */
const reviewWriteSeq = (ref: PrRefPayload): number => reviewWrites.get(prTabKey(ref)) ?? 0;

const setReviewFor = (ref: PrRefPayload, review: ReviewPayload): void => {
  queryClient.setQueryData(reviewKey(ref), review);
  reviewWrites.set(prTabKey(ref), reviewWriteSeq(ref) + 1);
};

/**
 * Adopts a mutation's response as the review cache — unless another write landed
 * while the request was in flight (`since` is the write count captured just
 * before it was issued). Such a response is a snapshot of a world that no longer
 * exists: adopting it would revert the newer write. Refetching instead is the
 * fix rather than merging, because a full snapshot carries no information about
 * WHICH parts of it are stale — there is no principled field-by-field merge
 * between two whole payloads, whereas one extra GET yields a single truth that
 * contains both changes. The cost is bounded: only overlapping mutations pay it,
 * one read each. A failed refetch leaves the newer cache in place — never the
 * stale snapshot.
 */
const adoptReview = async (
  ref: PrRefPayload,
  since: number,
  review: ReviewPayload,
): Promise<void> => {
  const before = queryClient.getQueryData<ReviewPayload>(reviewKey(ref));
  if (reviewWriteSeq(ref) === since) {
    setReviewFor(ref, review);
    expandCreatedThreads(ref, before, review);
    return;
  }
  try {
    const fresh = await fetchReview(ref);
    setReviewFor(ref, fresh);
    expandCreatedThreads(ref, before, fresh);
  } catch {
    // Keep whatever the newer write left; the next read reconciles.
  }
};

/**
 * Expands the threads a mutation's response has and the cache did not: the
 * ones the viewer just created, which must never be born collapsed under
 * "Collapse comments". Other people's new threads arrive by refetch, not here.
 * Collapse state is the ACTIVE tab's, so only its own posts count.
 */
const expandCreatedThreads = (
  ref: PrRefPayload,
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
 * behavior. `reviewWrites`/`checksWrites` would make a later test's response
 * look stale (and so trigger a phantom refetch); `staleToastedEpoch` would
 * swallow a stale-viewed toast a later test asserts on. All of them are latent today only because no two tests happen to collide yet.
 */
export const resetActionLatches = (): void => {
  reviewWrites.clear();
  checksWrites.clear();
  resetPendingReview();
  offeredUndo = null;
  staleToastedEpoch.clear();
  pendingResolve = null;
  blameClosedAt = 0;
};

const getReviewFor = (ref: PrRefPayload): ReviewPayload | undefined =>
  queryClient.getQueryData(reviewKey(ref));

const setNotesFor = (ref: PrRefPayload, notes: NotesPayload): void => {
  queryClient.setQueryData(notesKey(ref), notes);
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
  if (session.commits.some((commit) => commit.oid === scope)) return false;
  toast(`Commit ${scope.slice(0, 7)} is no longer in this PR — showing All changes`);
  switchScope("head");
  return true;
};

const scopeFiles = (): FileView[] => {
  const session = getSession();
  return session ? filesInScope(session, useUi.getState().scope) : [];
};

const currentVisible = (): FileView[] => {
  const { filter, hideReviewed, fileSort, fileSortDirection } = useUi.getState();
  return visibleFiles(scopeFiles(), filter, hideReviewed, fileSort, fileSortDirection);
};

/**
 * The order j/k should traverse: tree mode skips files inside a collapsed directory (they
 * aren't visible); flat mode groups by directory the same way the file pane renders it
 * (see `flatFileOrder`), so navigation always matches what's on screen even when the sort
 * scatters a directory's files into more than one run. Filtering ignores collapse state in
 * both. `fileSort`/`fileSortDirection` are applied inside `currentVisible`, then carried
 * into `buildTree` so tree mode's directory ordering and per-directory file order agree
 * with it too.
 */
const orderedVisible = (): FileView[] => {
  const { treeView, collapsedDirs, filter, fileSort, fileSortDirection, groupByDirectory } =
    useUi.getState();
  const files = currentVisible();
  if (!treeView) return flatFileOrder(files, groupByDirectory);
  return visibleFilesInTree(
    buildTree(files, fileSort, fileSortDirection),
    collapsedDirs,
    filter !== "",
  );
};

/**
 * Review navigation's file order (spec §2.3): the sidebar's sort, grouping and
 * filter, the same list j/k walk, but every file in it, so collapsed tree
 * directories and hidden reviewed files are included (reviewed files have
 * nothing to land on anyway, unless a queued write unmarks one), limited to
 * the open folder's root.
 */
export const navOrderFiles = (): FileView[] => {
  const { treeView, filter, fileSort, fileSortDirection, groupByDirectory, dir } = useUi.getState();
  const files = visibleFiles(scopeFiles(), filter, false, fileSort, fileSortDirection);
  const ordered = treeView
    ? visibleFilesInTree(buildTree(files, fileSort, fileSortDirection), new Set(), filter !== "")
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

const fileEntry = (path: string | null): FileView | null =>
  scopeFiles().find((file) => file.path === path) ?? null;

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
export const openPr = (ref: PrRefPayload, identity?: PrIdentity): void => {
  openTab(ref, identity);
};

/**
 * Opens a PR tab WITHOUT activating it or leaving the current view — the PR
 * dashboard's ⌘/Ctrl-click and ⇧Enter row actions (design §3.4's "open in a
 * background tab, stay on the dashboard"). This is the case `identity` matters
 * most for: a background tab has no session and may never get one.
 */
export const openPrBackground = (ref: PrRefPayload, identity?: PrIdentity): void => {
  openTabBackground(ref, identity);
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
 */
export const openPrFromText = (text: string): Promise<void> =>
  runExclusive(openPrKey(text), async () => {
    const result = await post<OpenPrResult>("/api/pr/open", { ref: text });
    openPr(result.ref);
  });

/**
 * Selects a file. In folder view, a file under the document's root just moves
 * the active SECTION (the document stays); a file outside it drops back to the
 * single-file view — the document has no section to land on.
 */
export const selectFile = (path: string | null): void => {
  const { dir } = useUi.getState();
  if (path !== null && dir !== null && underDir(path, dir)) setActivePanelLocation(path, dir);
  else setActivePanelPath(path);
  if (path) expandAncestors(path);
};

/** Opens `path` in a new split panel beside the active one (middle/ctrl+click). */
export const openInSplit = (path: string): void => {
  openSplitPanel(path);
  expandAncestors(path);
};

/** Opens a historical file snapshot at an exact revision in a pinned split panel. */
export const viewFileAtCommit = (path: string, rev: string, line?: number | null): void => {
  openBlobPanel(path, rev, line);
};

/** The same view: one commit compared with one parent. */
const sameCommitView = (a: CommitRefPayload, b: CommitRefPayload): boolean =>
  a.owner === b.owner && a.repo === b.repo && a.oid === b.oid && a.parent === b.parent;

let tabsMade = 0;
const newTabId = (): string => `commit-tab-${Date.now().toString(36)}-${++tabsMade}`;

/**
 * Opens a dedicated commit inspection session, optionally compared with a
 * given parent, focused on a line, and placed in a line's history (`nav`).
 */
export const openCommitSession = (
  owner: string,
  repo: string,
  oid: string,
  path?: string,
  extra: Pick<CommitRefPayload, "parent" | "focus" | "nav"> = {},
): void => {
  const currentPr = useUi.getState().pr;
  const targetPath = extra.focus?.path ?? path ?? useUi.getState().path ?? undefined;
  const currentCommits = useUi.getState().commitTabs ?? [];
  // A tab already showing this view takes it again, in place.
  const existing = currentCommits.find((c) => sameCommitView(c, { owner, repo, oid, ...extra }));
  const commitRef: CommitTab = {
    owner,
    repo,
    oid,
    path: targetPath,
    ...extra,
    tab: existing ? existing.tab : newTabId(),
  };
  const nextCommits = existing
    ? currentCommits.map((c) => (c === existing ? commitRef : c))
    : [...currentCommits, commitRef];
  useUi.setState((state) => ({
    activeCommit: commitRef,
    commitTabs: nextCommits,
    lastReviewRef: currentPr ?? state.lastReviewRef,
    blamePanelOpen: false,
  }));
};

/**
 * Shows `next` in the active commit tab, in place (a step through a line's
 * history). Only that tab changes, whatever the other tabs show.
 */
const replaceActiveCommit = (next: CommitRefPayload): void => {
  useUi.setState((state) => {
    const current = state.activeCommit;
    const tabs = state.commitTabs ?? [];
    const tab = current ? current.tab : newTabId();
    const shown: CommitTab = { ...next, tab };
    return {
      activeCommit: shown,
      commitTabs: current
        ? tabs.map((other) => (other.tab === tab ? shown : other))
        : [...tabs, shown],
    };
  });
};

/** Returns to a commit tab exactly as it was left: its parent, line and history. */
export const activateCommitTab = (tab: CommitTab): void => {
  const currentPr = useUi.getState().pr;
  useUi.setState((state) => ({
    activeCommit: tab,
    lastReviewRef: currentPr ?? state.lastReviewRef,
    blamePanelOpen: false,
  }));
};

/** `Earlier change to this line`: opens the step before, remembering this one for Later. */
export const stepToEarlierCommit = (earlier: Omit<CommitRefPayload, "later">): void => {
  const current = useUi.getState().activeCommit;
  if (!current) return;
  const { later = [], tab: _tab, ...here } = current;
  replaceActiveCommit({ ...earlier, later: [here, ...later] });
};

/**
 * `Previous commit` / `Next commit`: shows a neighbouring commit in the
 * active tab, on the same file. A plain commit view: the line history the
 * tab was following stays behind.
 */
export const stepToCommit = (oid: string, path: string | undefined): void => {
  const current = useUi.getState().activeCommit;
  if (!current) return;
  replaceActiveCommit({
    owner: current.owner,
    repo: current.repo,
    oid,
    ...(path === undefined ? {} : { path }),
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
    return {
      commitTabs: nextCommits,
      activeCommit: wasActive ? (nextCommits[0] ?? null) : state.activeCommit,
    };
  });
};

/** Returns from commit inspection to the active PR review. */
export const returnToPrReview = (): void => {
  const lastPr = useUi.getState().lastReviewRef;
  useUi.setState({
    activeCommit: null,
    pr: lastPr ?? useUi.getState().tabs[0] ?? null,
  });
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
    applyScopeMemory("current");
  }
};

const applyScopeMemory = (prefer: ScopePreference): void => {
  const state = useUi.getState();
  const panels = resolvePanels(
    state.locations[state.scope],
    state.panels,
    currentVisible(),
    prefer,
  );
  adoptPanelLayout(panels);
  const path = activePanelPath(panels);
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
  const composer = state.composer;
  const keepLine =
    composer !== null &&
    state.drafts[lineDraftKey(composer.path, composer.side, composer.line, composer.startLine)] !==
      undefined;
  const keepFile =
    state.fileComposerPath !== null &&
    state.drafts[fileDraftKey(state.fileComposerPath)] !== undefined;
  return {
    composer: keepLine ? composer : null,
    fileComposerPath: keepFile ? state.fileComposerPath : null,
    lineSelection: null,
    focusLine: null,
    noteForm: null,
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
let pendingResolve: { prKey: string; scope: string; prefer: ScopePreference } | null = null;

/** True while `scope`'s deferred resolve is still waiting for its view. */
const resolvePending = (prKey: string, scope: string): boolean =>
  pendingResolve !== null && pendingResolve.prKey === prKey && pendingResolve.scope === scope;

/** Takes the pending preference for `scope`, clearing the slot. */
const takePendingResolve = (prKey: string, scope: string): ScopePreference | null => {
  const waiting = pendingResolve;
  if (waiting === null || waiting.prKey !== prKey || waiting.scope !== scope) return null;
  pendingResolve = null;
  return waiting.prefer;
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
  { prefer = "current" }: { prefer?: ScopePreference } = {},
): void => {
  const state = useUi.getState();
  // Selecting the scope you are already in is a no-op, not a re-pick: it must
  // not shuffle inactive panels (or the active file) under the user.
  if (state.scope === scope) return;
  // Before the first file pick there is nothing to remember and nothing to
  // resolve against — `useFileBoot` owns the initial selection, including a
  // deep link's own `file=`/`dir=`, and re-resolving here would throw away the
  // restored panel layout it reads.
  if (!state.booted) {
    useUi.setState({ scope, ...clearedByScopeSwitch(state) });
    return;
  }
  const prKey = state.pr ? prTabKey(state.pr) : null;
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
    if (prKey !== null) pendingResolve = { prKey, scope, prefer };
    return;
  }
  pendingResolve = null;
  applyScopeMemory(prefer);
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
  ref: PrRefPayload,
  matches: (scope: string) => boolean,
): void => {
  void queryClient.cancelQueries({
    predicate: (query) =>
      query.queryKey[0] === "range" &&
      query.queryKey[1] === prQueryKey(ref) &&
      typeof query.queryKey[2] === "string" &&
      matches(query.queryKey[2]) &&
      query.state.fetchStatus === "fetching",
  });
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
const viewLanded = (ref: PrRefPayload, scope: string, _payload: RangeViewPayload): void => {
  const pending = takePendingResolve(prTabKey(ref), scope);
  if (isActive(ref) && useUi.getState().scope === scope && useUi.getState().booted) {
    applyScopeMemory(pending ?? "current");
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
export const ensureRangeView = (ref: PrRefPayload, scope: string): void => {
  if (fetchedScopeQuery(scope) === null) return;
  if (!queryClient.getQueryData(sessionKey(ref))) return;
  const cached = queryClient.getQueryData(rangeViewKey(ref, scope));
  if (cached !== undefined) {
    if (queryClient.getQueryState(rangeViewKey(ref, scope))?.isInvalidated) {
      need(ref, { kind: "range", scope }, "fresh");
    }
    return;
  }
  // A recorded failure waits for an explicit retry, never every re-render.
  if (rangeViewFailed(queryClient, ref, scope)) return;
  // A refresh cancels a fetch in flight and asks again: wait for that one.
  const load = (): Promise<RangeViewPayload> =>
    queryClient
      .fetchQuery(rangeViewQuery(ref, scope))
      .catch((error: unknown) => (isCancelledError(error) ? load() : Promise.reject(error)));
  load()
    .then((payload) => viewLanded(ref, scope, payload))
    .catch((error: unknown) => {
      // The view will never arrive, so the switch that was waiting for it is
      // over: a later refetch of this same scope must read as a plain refetch,
      // not as a switch into it (which would yank the selection back to
      // wherever the scope was last left).
      takePendingResolve(prTabKey(ref), scope);
      if (isActive(ref) && useUi.getState().scope === scope) {
        toast(`Could not load commit range: ${message(error)}`);
        switchScope("head");
      }
    });
};

/** Clears a fetched scope's recorded failure and asks for it again. */
export const retryScopeView = (ref: PrRefPayload, scope: string): void => {
  void queryClient
    .resetQueries({ queryKey: rangeViewKey(ref, scope), exact: true })
    .then(() => ensureRangeView(ref, scope));
};

/**
 * j/k. In folder view navigation stays within the document: it moves between
 * its file sections (clamped at the folder's edges) rather than wandering out
 * into files the document doesn't show.
 */
export const moveFile = (delta: number): void => {
  const { dir } = useUi.getState();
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
  selectFile(path);
  useUi.setState({ focusLine: line === null ? null : `RIGHT:${String(line)}` });
};

/**
 * Opens the folder ("document") view rooted at `dir` ("" = the whole scope)
 * in the active panel. The active file stays the active section when it lives
 * under the folder; otherwise the first unreviewed file under it is picked.
 */
export const openFolderView = (dir: string): void => {
  const { path: current, focusLine, pr, panels } = useUi.getState();
  const prKey = pr ? prTabKey(pr) : "none";
  const currentPanelId = panels.active;
  const saved = panelAnchors.get(`${prKey}|${currentPanelId}`) ?? panelAnchors.get(`${prKey}|main`);

  const files = filesUnderDir(currentVisible(), dir);
  const path =
    current !== null && underDir(current, dir)
      ? current
      : (files.find((file) => !file.reviewed)?.path ?? files[0]?.path ?? null);

  let targetFocusLine = current === path ? focusLine : null;
  if (!targetFocusLine && saved && path) {
    const match = saved.anchors.find((a) => a.sectionPath === path);
    if (match) targetFocusLine = match.key;
    else if (current === path && saved.focusLine) targetFocusLine = saved.focusLine;
  }

  setActivePanelLocation(path, dir);
  if (path) expandAncestors(path);
  if (targetFocusLine) {
    useUi.setState({ focusLine: targetFocusLine });
  }
};

/** Leaves folder view, keeping the active section's file as the single file. */
export const closeFolderView = (): void => {
  const { path, dir, focusLine, pr, panels } = useUi.getState();
  const prKey = pr ? prTabKey(pr) : "none";
  const currentPanelId = panels.active;
  const saved = panelAnchors.get(`${prKey}|${currentPanelId}`) ?? panelAnchors.get(`${prKey}|main`);

  let targetFocusLine = focusLine;
  if (!targetFocusLine && saved && path) {
    const match = saved.anchors.find((a) => a.sectionPath === path);
    if (match) targetFocusLine = match.key;
    else if (saved.anchors.length > 0) targetFocusLine = saved.anchors[0]!.key;
  }

  if (dir !== null) setActivePanelPath(path);
  if (targetFocusLine) {
    useUi.setState({ focusLine: targetFocusLine });
  }
};

/** Single-file ↔ folder view for the active panel (`f`, or the header button).
 * Entering folder view roots the document at the active file's directory. */
export const toggleFolderView = (): void => {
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
  setPanelLocation(id, path, panel.dir);
};

/* -------------------------------------------------------------- reviewed */

/** How long to wait after kicking off an implicit Viewed push before checking whether it failed. */
const SYNC_STATUS_CHECK_DELAY_MS = 1500;

/**
 * After the server kicks off an implicit push of the given paths to
 * GitHub's Viewed state (see `pushImplicitViewed` in `src/server.ts`), waits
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
const queueCheck = <
  R extends {
    views: readonly FileViewUpdate[];
    summary: ReviewSummary;
    at?: number;
    epoch?: number;
    undoTop?: UndoTop | null;
    identities?: Record<string, string>;
    mode?: WhitespaceMode;
  },
>(
  pr: PrRefPayload,
  cached: SessionWithRanges,
  scope: string,
  verdicts: ReadonlyMap<string, boolean>,
  request: (expectedHead: string, op: string, epoch: number) => Promise<R>,
  landed: (result: R) => void,
): Promise<void> => {
  const identities = captureIdentities(cached, scope);
  const entry: PendingReview = {
    scope,
    revs: scopeRevs(cached, scope),
    headRevs: scopeRevs(cached, "head"),
    change: { kind: "check", verdicts },
    seq: nextPendingSeq(),
  };
  bumpUndoIntentToken();
  addPending(pr, entry);
  const expectedHead = expectedHeadFor(cached, scope);

  return enqueue<R>(pr, {
    intent: entry,
    send: (op, epoch) => request(expectedHead, op, epoch),
    landed: (outcome) => {
      reviewWriteLanded(pr);
      if (outcome.kind === "answered") {
        const answer = outcome.answer;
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
        landed(answer);
      } else if (outcome.kind === "committed") {
        acknowledge(pr, entry, {
          at: outcome.committed,
          epoch: outcome.epoch,
          identities,
        });
        if (outcome.epoch !== epochOf(pr)) {
          needAll(pr, "fresh");
        } else {
          needAll(pr, outcome.committed);
        }
        toast("Saved");
      } else if (outcome.kind === "refused") {
        removePending(pr, entry);
        if (outcome.code === "stale_mode" || outcome.code === "stale_revisions") {
          invalidateMarks(pr);
          needAll(pr, "fresh");
        } else {
          failureToast("Mark failed", outcome.reason);
        }
      } else if (outcome.kind === "owner") {
        removePending(pr, entry);
        needAll(pr, "fresh");
        toast("Your change wasn't saved: purr restarted. Try again.");
      }
    },
  }).then((outcome) => {
    if (outcome.kind === "refused") {
      throw new Error(outcome.reason);
    }
    if (outcome.kind === "owner") {
      throw new Error("purr restarted");
    }
  });
};

const setReviewedFor = (
  pr: PrRefPayload,
  path: string,
  reviewed: boolean,
  advance: boolean,
): Promise<void> => {
  const before = orderedVisible().map((file) => file.path);
  const syncStatusUrl = prUrl(pr, "/sync-status");
  const cached = getSessionFor(pr);
  if (!cached) {
    toast(REVIEW_NOT_READY_TOAST);
    return Promise.resolve();
  }
  const scope = currentCommit();
  // Whether the answer, rather than the click, may advance (spec §3.4).
  let advanceOnAnswer = false;

  // Every check is sent: whether it has anything to write is the server's
  // to decide, and its answer names what a standing entry still blocks
  // (pending-optimism spec §3).
  const written = queueCheck(
    pr,
    cached,
    scope,
    new Map([[path, reviewed]]),
    (expectedHead, op, epoch) =>
      post<ReviewedResult>(
        `${prUrl(pr, "/reviewed")}?op=${encodeURIComponent(op)}&epoch=${epoch}`,
        {
          path,
          commit: scope,
          reviewed,
          expectedHead,
          mode: modeOf(useUi.getState()),
        },
      ),
    (result) => {
      landedReviewed(pr, path, reviewed, result, syncStatusUrl);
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

/**
 * What a check's answer tells the reviewer (pending-optimism spec §3.3).
 * When a standing entry still blocks files it checked, the toast says what
 * is left: in All changes the panel opens on them and the toast offers
 * Undo; elsewhere its Show opens it there. A check that wrote nothing
 * offers no Undo.
 */
const landedCheck = (
  pr: PrRefPayload,
  marked: string,
  remainder: string,
  blocked: readonly string[],
  transactionId: string,
  undoInfo?: OfferedUndoInfo,
): void => {
  if (blocked.length === 0) {
    offerUndo(pr, marked, transactionId, undoInfo);
    return;
  }
  const text = transactionId === "" ? remainder : `${marked}; ${remainder}`;
  if (isActive(pr) && useUi.getState().scope === "head") {
    offerUndo(pr, text, transactionId, undoInfo);
    openSinceNotice(blocked);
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
  pr: PrRefPayload,
  path: string,
  reviewed: boolean,
  result: ReviewedResult,
  syncStatusUrl: string,
): void => {
  const undoInfo: OfferedUndoInfo = {
    at: result.at,
    committed: result.committed,
    identities: result.identities,
    before: result.before,
  };
  if (reviewed) {
    const blocked = result.blocked;
    const remainder = blocked[0] === undefined ? "" : standingDetail(result.summary, blocked[0]);
    landedCheck(pr, "Marked reviewed", remainder, blocked, result.transactionId, undoInfo);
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
}

interface OfferedUndo extends OfferedUndoInfo {
  prKey: string;
  transactionId: string;
  action: ToastAction;
  token: number;
}

/**
 * The Undo toast on screen and the PR it belongs to. The toast's Undo
 * reverts its own transaction only while it is the newest on the PR's
 * stack, so any later review write on that PR withdraws it (spec §7.2);
 * `u` keeps going further back.
 */
let offeredUndo: OfferedUndo | null = null;

/**
 * Withdraws `pr`'s Undo toast, if one is still up — or, given
 * `transactionId`, only when the Undo up is that transaction's (a late
 * answer for an older Undo must not take down a newer one).
 */
const withdrawUndo = (pr: PrRefPayload, transactionId?: string): void => {
  if (offeredUndo?.prKey !== prTabKey(pr)) return;
  if (transactionId !== undefined && offeredUndo.transactionId !== transactionId) return;
  if (useUi.getState().toast?.action === offeredUndo.action) dismissToast();
  offeredUndo = null;
};

onNewCarryOver((pr, _before, _after, readToken) => {
  if (offeredUndo && (readToken === undefined || offeredUndo.token <= readToken)) {
    withdrawUndo(pr);
  }
});

export const bumpReviewWriteGenForTests = (): number => bumpUndoIntentToken();

/** What every successful review write does first: newer than any range answer in flight, and the end of the previous write's Undo. */
const reviewWriteLanded = (pr: PrRefPayload): void => {
  withdrawUndo(pr);
};

/** Toasts `text` with an Undo of `transactionId` (none when the write recorded no transaction). */
export const offerUndo = (
  pr: PrRefPayload,
  text: string,
  transactionId: string,
  info?: OfferedUndoInfo,
): void => {
  if (transactionId === "") {
    toast(text);
    return;
  }
  const action: ToastAction = {
    label: "Undo",
    run: () => void undoLastReview(transactionId, pr),
  };
  offeredUndo = {
    prKey: prTabKey(pr),
    transactionId,
    action,
    token: getUndoIntentToken(),
    at: info?.at,
    committed: info?.committed,
    identities: info?.identities,
    before: info?.before,
  };
  toast(text, action);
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
export const reviewRecordsUpdated = async (pr: PrRefPayload): Promise<void> => {
  const cached = getSessionFor(pr);
  if (!cached) return;
  reviewWriteLanded(pr);
  needAll(pr, "fresh");
};

/**
 * After the event stream reconnects: a carry-over may have been announced
 * while it was down. Raises fresh needs for the session.
 */
export const recheckReviewRecords = async (pr: PrRefPayload): Promise<void> => {
  needAll(pr, "fresh");
};

const canInstantUndo = (pr: PrRefPayload, transactionId?: string): boolean => {
  if (!offeredUndo || offeredUndo.prKey !== prTabKey(pr)) {
    return false;
  }
  if (transactionId !== undefined && offeredUndo.transactionId !== transactionId) {
    return false;
  }
  const { at, committed, before, identities } = offeredUndo;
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
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));

  for (const scope of rowsMap.keys()) {
    if (scope === "head") {
      if (!session) return false;
      const headRev = session.stamp?.revision ?? 0;
      if (headRev > at) return false;
      const headId = session.identities?.head ?? "head";
      if (identities["head"] !== undefined && identities["head"] !== headId) return false;
    } else if (session?.commits?.some((c) => c.oid === scope)) {
      if (!session) return false;
      const commitRev = session.stamp?.revision ?? 0;
      if (commitRev > at) return false;
      const commitId = session.identities?.commits?.[scope] ?? scope;
      if (identities[scope] !== undefined && identities[scope] !== commitId) return false;
    } else {
      const rangeView = queryClient.getQueryData<RangeViewPayload>(rangeViewKey(pr, scope));
      if (!rangeView) return false;
      const rangeRev = rangeView.stamp?.revision ?? 0;
      if (rangeRev > at) return false;
      const rangeId = rangeView.identity ?? scope;
      if (identities[scope] !== undefined && identities[scope] !== rangeId) return false;
    }
  }

  return true;
};

const getUndoTopState = (pr: PrRefPayload) => {
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));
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

const waitForUndoTop = (pr: PrRefPayload, intent: PendingReview): Promise<boolean> => {
  const isTabOpen = useUi.getState().tabs.some((t) => prTabKey(t) === prTabKey(pr));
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
      if (qKey[0] === "session" && qKey[1] === queryPrKey(pr)) {
        onEvent();
      }
    });

    const unsubPending = subscribePending(() => {
      onEvent();
    });

    const unsubTabClose = onTabClose((closedPr) => {
      if (prTabKey(closedPr) === prTabKey(pr)) {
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
 * Undoes `pr`'s newest review action — `transactionId`'s only, from a
 * toast, or resolved from `undoTop` for keyboard Undo (`u`).
 * Enqueues on the PR's review write queue in click order.
 */
export const undoLastReview = async (
  transactionId?: string,
  pr: PrRefPayload = activePr(),
): Promise<void> => {
  const cached = getSessionFor(pr);
  if (!cached) return;

  const myToken = bumpUndoIntentToken();
  const superseded = (): boolean => getUndoIntentToken() > myToken;

  const beforeRows = offeredUndo?.before;
  const targetTransactionId =
    transactionId ?? (canInstantUndo(pr) ? offeredUndo?.transactionId : undefined);
  const isInstant = canInstantUndo(pr, targetTransactionId);

  if (targetTransactionId !== undefined) {
    withdrawUndo(pr, targetTransactionId);
  }

  const intent: PendingReview = {
    scope: "head",
    revs: scopeRevs(cached, "head"),
    headRevs: scopeRevs(cached, "head"),
    change: isInstant && beforeRows ? { kind: "restore", rows: beforeRows } : { kind: "undo" },
    seq: nextPendingSeq(),
  };

  addPending(pr, intent);

  await enqueue<UndoResult>(pr, {
    intent,
    send: async (op, epoch) => {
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
        `${prUrl(pr, "/review/undo")}?op=${encodeURIComponent(op)}&epoch=${epoch}`,
        targetId !== undefined
          ? { transactionId: targetId, mode: modeOf(useUi.getState()) }
          : { mode: modeOf(useUi.getState()) },
      );
    },
    landed: (out) => {
      const quiet = superseded();

      if (out.kind === "answered") {
        const answer = out.answer;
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
          withdrawUndo(pr);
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
      } else if (out.kind === "committed") {
        acknowledge(pr, intent, {
          at: out.committed,
          epoch: out.epoch,
          identities: captureIdentities(cached, "head"),
        });
        if (out.epoch !== epochOf(pr)) {
          needAll(pr, "fresh");
        } else {
          needAll(pr, out.committed);
        }
        toast("Saved");
      } else if (out.kind === "refused") {
        removePending(pr, intent);
        if (out.code === "stale_mode" || out.code === "stale_revisions") {
          invalidateMarks(pr);
          needAll(pr, "fresh");
        }
        if (!quiet && out.reason !== "Undo cancelled") {
          if (targetTransactionId === undefined) {
            failureToast("Undo failed", out.reason);
          } else {
            offerUndo(pr, failureText("Undo failed", out.reason), targetTransactionId);
          }
        }
      } else if (out.kind === "owner") {
        removePending(pr, intent);
        needAll(pr, "fresh");
        toast("Your change wasn't saved: purr restarted. Try again.");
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
  { advance = false }: { advance?: boolean } = {},
): Promise<void> => setReviewedFor(activePr(), path, reviewed, advance);

/**
 * The file row menu's Reset review here: one write that unmarks every changed
 * line of the file in the current view. In stage 1 that is exactly an uncheck.
 */
export const resetFileReview = (path: string): Promise<void> => setReviewed(path, false);

export const toggleReviewed = (): void => {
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
  pr: PrRefPayload,
  paths: string[],
  reviewed: boolean,
): Promise<void> => {
  const syncStatusUrl = prUrl(pr, "/sync-status");
  const cached = getSessionFor(pr);
  if (!cached) {
    toast(REVIEW_NOT_READY_TOAST);
    return Promise.resolve();
  }
  const scope = currentCommit();
  return queueCheck(
    pr,
    cached,
    scope,
    new Map(paths.map((path) => [path, reviewed])),
    (expectedHead, op, epoch) =>
      post<ReviewedBulkResult>(
        `${prUrl(pr, "/reviewed/bulk")}?op=${encodeURIComponent(op)}&epoch=${epoch}`,
        {
          paths,
          commit: scope,
          reviewed,
          expectedHead,
          mode: modeOf(useUi.getState()),
        },
      ),
    (result) => {
      const undoInfo: OfferedUndoInfo = {
        at: result.at,
        committed: result.committed,
        identities: result.identities,
        before: result.before,
      };
      const files = `${paths.length} ${paths.length === 1 ? "file" : "files"}`;
      if (reviewed) {
        // A blocked file may still have had lines written, so the toast
        // counts every file it marked and says how many are still blocked.
        const blockedCount = result.blocked.length;
        landedCheck(
          pr,
          `Marked ${files} reviewed`,
          result.transactionId === ""
            ? `${plural(blockedCount, "file", "files")} changed since your review`
            : `${blockedCount} of them still changed since your review`,
          result.blocked,
          result.transactionId,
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

export const markAllInScope = async (): Promise<void> => {
  const paths = scopeFiles()
    .filter(countsForReview)
    .map((file) => file.path);
  await bulkSetReviewed(paths, true);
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
const addCommentTo = async (
  pr: PrRefPayload,
  path: string | null,
  {
    side,
    line,
    startLine,
    body,
    mode = "review",
    commit,
    scope = "head",
    target,
  }: {
    side: Side;
    line: number;
    startLine?: number;
    body: string;
    mode?: CommentMode;
    /** An earlier PR commit to anchor at — see `CommentAnchor.commit`. */
    commit?: string;
    scope?: string;
    /** The composer's original target in the active scope (which may differ from head anchor). */
    target?: {
      path?: string | null;
      side: Side;
      line: number;
      startLine?: number;
    };
  },
): Promise<CommentOutcome> => {
  const at = reviewWriteSeq(pr);
  const targetKey = lineDraftKey(
    target ? (target.path ?? null) : path,
    target ? target.side : side,
    target ? target.line : line,
    target ? target.startLine : startLine,
  );
  try {
    const review = await post<ReviewPayload>(prUrl(pr, "/review/comments"), {
      path,
      side,
      line,
      ...(startLine === undefined ? {} : { startLine, startSide: side }),
      body,
      mode,
      ...(commit === undefined ? {} : { commit }),
    });
    await adoptReview(pr, at, review);
    // Only success closes the composer — a failure keeps the text in place.
    // Closes only the composer that posted, leaving another composer open if the user opened one meanwhile.
    if (isActive(pr)) {
      useUi.setState((state) => {
        const c = state.composer;
        if (c && lineDraftKey(c.path, c.side, c.line, c.startLine) === targetKey) {
          return { composer: null, lineSelection: null };
        }
        return {};
      });
    }
    dismissToastFor(targetKey);
    // Accepted into the server's offline outbox rather than posted: it
    // renders with the pending-sync chip and syncs on reconnect — say so.
    if (review.offline) toast(SAVED_OFFLINE_TOAST);
    else if (mode === "single") toast("Comment posted");
    return POSTED;
  } catch (error) {
    const failedPath = target ? (target.path ?? "") : (path ?? "");
    const failedSide = target ? target.side : side;
    const failedLine = target ? target.line : line;
    const failedStartLine = target ? target.startLine : startLine;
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
        ),
    });
    return { posted: false, reason: failureText("Comment failed", error) };
  }
};

/**
 * Whether a composer's comment went up — and, when it didn't (a refusal, or
 * a failed post), why, so the composer can keep the draft and say so where
 * the text is rather than only in a passing toast.
 */
export type CommentOutcome = { posted: true } | { posted: false; reason: string };

const POSTED: CommentOutcome = { posted: true };

/** Refuses a post before it is sent: the toast, and the outcome the composer keeps the draft on. */
const refuse = (reason: string): Promise<CommentOutcome> => {
  toast(reason);
  return Promise.resolve({ posted: false, reason });
};

/**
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
}): Promise<CommentOutcome> => {
  const pr = activePr();
  // The anchor's file is the ACTIVE panel's — the same value the request posts.
  const path = useUi.getState().path;
  return runExclusive(commentKey(pr, path ?? "", args.side, args.line), () =>
    addCommentTo(pr, path, args),
  );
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
  /**
   * Set when the target's content is not in the PR's current diff: the
   * earlier PR commit to anchor at instead, as an oid or `<oid>^` (the
   * server resolves it). GitHub numbers such a comment in base...commit,
   * where content a PR commit added is a RIGHT line — so `side` is RIGHT and
   * `line` is numbered in that commit's blob (see src/commitAnchor.ts).
   */
  commit?: string;
}

/** The blob a composer row's line is numbered in, on the scope's diff. */
const composerBlob = (
  session: SessionWithRanges,
  scope: string,
  file: Pick<DiffFile, "path" | "oldPath">,
  side: Side,
  rowRevs?: { left: string; right: string },
): BlobRef | null => {
  const scoped = scopeRevs(session, scope);
  const revs = rowRevs ? { base: rowRevs.left, head: rowRevs.right } : scoped;
  if (side === "RIGHT") return file.path === null ? null : { rev: revs.head, path: file.path };
  if (revs.base === null) throw new BaselinePendingError();
  return file.oldPath === null ? null : { rev: revs.base, path: file.oldPath };
};

/**
 * Whether a composer target's rows are the head scope's at the PR's current
 * head and base, so its line numbers are GitHub's as they stand: no
 * translation, and the post fires within the click's own tick. Rows from
 * before a push (`target.revs` naming older revs) are translated like any
 * other scope's. With no session in hand nothing can be translated, and the
 * rows are taken as they are.
 */
export const rowsAtHead = (
  session: Pick<SessionPayload, "head" | "base"> | undefined,
  scope: string,
  target: { revs?: { left: string; right: string } },
): boolean =>
  scope === "head" &&
  (target.revs === undefined ||
    session === undefined ||
    (target.revs.right === session.head && target.revs.left === session.base));

/** The refusal while a since scope's left side (its baseline, design 2026-09-24 §7) is still loading. */
export const BASELINE_PENDING_TOAST =
  "This scope's left side is still loading — try again in a moment";

/**
 * A LEFT row of a since scope whose range view (the only carrier of its
 * baseline T) has not loaded: its line is numbered in T, which nothing on
 * the client knows yet, so no anchor can be computed — thrown rather than
 * answered, so no refusal is ever cached for it.
 */
export class BaselinePendingError extends Error {
  constructor() {
    super(BASELINE_PENDING_TOAST);
  }
}

/** Whether a composer target on `side` must wait for `scope`'s since baseline (see `BaselinePendingError`). */
export const awaitsSinceBaseline = (
  session: SessionWithRanges | undefined,
  scope: string,
  side: Side,
): boolean =>
  side === "LEFT" &&
  session !== undefined &&
  parseScope(scope)?.kind === "since" &&
  scopeRevs(session, scope).base === null;

/**
 * The rev a commit-anchored comment is posted at, for a scope row's blob:
 * `rev` itself (symbolic — `<oid>^` stays as written; the server resolves
 * it, per @purr/scope's rule) when it names a PR commit, else null. Whether
 * it does is the shared `prCommitOf` rule, the one the server validates with.
 */
const anchorRevOf = (session: SessionPayload, rev: string): string | null =>
  rev === session.head || prCommitOf(session.commits, rev) === null ? null : rev;

/**
 * Where a row clicked in the ACTIVE scope's diff is anchored on GitHub.
 * GitHub records a review comment against a PR commit's base...commit diff
 * — normally head's (`commit_id` is the head oid; RIGHT lines are head-file
 * lines, LEFT lines base-file lines) — so a comment drafted on a commit
 * scope's row is posted at the row's HEAD number, not its scope-local one,
 * or GitHub (and purr's own placement) will show it on a different line than
 * the one clicked. Same blob-to-blob line map the placement rule reads
 * (lib/threadPlacement.ts), in the other direction: scope blob → head blob
 * for RIGHT, scope pre-image → base blob for LEFT.
 *
 * When the line (or any row of a range, or an insertion splitting the range)
 * does not survive to head, the comment is anchored at the PR commit whose
 * blob the row IS (`commit`): the content is there, as a line that commit's
 * base...commit diff added. Null only when neither exists — the row's blob
 * is not a PR commit's (the first commit's parent), or no session is in hand.
 */
export const resolveCommentAnchor = (
  pr: PrRefPayload,
  session: SessionWithRanges | undefined,
  scope: string,
  file: Pick<DiffFile, "path" | "oldPath" | "displayPath">,
  target: {
    side: Side;
    line: number;
    startLine?: number;
    revs?: { left: string; right: string; leftCommit: string | null };
  },
): CommentAnchor | null | Promise<CommentAnchor | null> => {
  const scopePath = file.displayPath ?? "";
  const range = target.startLine === undefined ? {} : { startLine: target.startLine };
  // Synchronous whenever no map is needed: the head scope's rows at the
  // current head ARE head lines, so the POST can fire within the click's own
  // tick (the composer's in-flight guard is keyed on the click, and the
  // request must be observable right after it). Only a real translation
  // returns a promise.
  if (rowsAtHead(session, scope, target)) {
    return { path: scopePath, side: target.side, line: target.line, ...range };
  }
  // A non-head scope with no session in hand cannot be translated — refusing
  // is the honest answer; posting the untranslated number would be exactly
  // the wrong-line anchor this exists to prevent.
  if (!session) return null;
  const headPath = headPathOf(session, scope, scopePath);
  const from = composerBlob(session, scope, file, target.side, target.revs);
  if (!from) return null;
  const atCommit = (): CommentAnchor | null => {
    // The commit the rows' diff names as holding their left side; the view's
    // only for a target recorded without rows.
    const leftCommit =
      target.side !== "LEFT"
        ? null
        : target.revs
          ? target.revs.leftCommit
          : leftCommitOf(session, scope, from.path);
    const commit =
      anchorRevOf(session, from.rev) ??
      (leftCommit !== null && anchorRevOf(session, leftCommit) !== null ? leftCommit : null);
    return commit === null
      ? null
      : { path: from.path, side: "RIGHT", line: target.line, ...range, commit };
  };
  const to: BlobRef =
    target.side === "RIGHT"
      ? { rev: session.head, path: headPath }
      : {
          rev: session.base,
          path: session.headFiles.find((entry) => entry.path === headPath)?.oldPath ?? headPath,
        };
  const finish = (map: (n: number) => number | null): CommentAnchor | null => {
    const line = map(target.line);
    if (line === null) return atCommit();
    const side = target.side;
    if (target.startLine === undefined) return { path: headPath, side, line };
    const start = map(target.startLine);
    // Every row of the range must survive, with nothing inserted between
    // them at head: mapped rows are monotonic, so a preserved span is
    // exactly as long as the source one.
    if (start === null || line - start !== target.line - target.startLine) return atCommit();
    for (let n = target.startLine + 1; n < target.line; n++) if (map(n) === null) return atCommit();
    return { path: headPath, side, line, startLine: start };
  };
  if (from.rev === to.rev && from.path === to.path) return finish((n) => n);
  return queryClient
    .fetchQuery({
      queryKey: lineMapKey(pr, from, to),
      queryFn: () => fetchLineMap(pr, from, to),
      staleTime: Infinity,
    })
    .then((map) =>
      finish(
        map.status === "absent"
          ? () => null
          : map.status === "same"
            ? (n) => n
            : (n) => mapLine(map.hunks, n),
      ),
    );
};

/** The refusal shown when a scope-local row has no line GitHub can anchor a comment at. */
export const NOT_AT_HEAD_TOAST =
  "This line isn't in the PR's current diff — comment on it from All changes";

/** Whether the viewer has a pending review open on `pr` (what "Add review comment" joins). */
const hasPendingReview = (pr: PrRefPayload): boolean =>
  queryClient.getQueryData<ReviewPayload>(reviewKey(pr))?.pending != null;

/**
 * Why posting at `anchor` in `mode` is refused, or null when it can post:
 * `NOT_AT_HEAD_TOAST` when GitHub has nowhere to anchor it, otherwise the
 * shared rules (`commentModes`) — the same ones the composer's buttons and
 * the server apply. `undefined` (not yet resolved) is judged like a head
 * anchor on one line: only the pending-review rule can refuse it yet.
 */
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
export const commentAnchorQuery = (
  pr: PrRefPayload,
  scope: string,
  file: Pick<DiffFile, "path" | "oldPath" | "displayPath">,
  target: {
    side: Side;
    line: number;
    startLine?: number;
    revs?: { left: string; right: string; leftCommit: string | null };
  },
) => {
  // Normalized copies, so the key holds exactly what the resolution reads.
  const anchorFile = { path: file.path, oldPath: file.oldPath, displayPath: file.displayPath };
  const anchorTarget = {
    side: target.side,
    line: target.line,
    ...(target.startLine === undefined ? {} : { startLine: target.startLine }),
    ...(target.revs === undefined ? {} : { revs: target.revs }),
  };
  const cached = getSessionFor(pr);
  const head = cached?.head ?? null;
  const base = cached ? scopeRevs(cached, scope).base : null;
  return {
    queryKey: [
      "comment-anchor",
      prQueryKey(pr),
      head,
      base,
      scope,
      anchorFile,
      anchorTarget,
    ] as const,
    queryFn: async (): Promise<CommentAnchor | null> =>
      resolveCommentAnchor(pr, getSessionFor(pr), scope, anchorFile, anchorTarget),
    staleTime: Infinity,
    retry: false,
  };
};

/**
 * The diff composer's post: resolves `target` (a row of `file` in the ACTIVE
 * scope) to its anchor (`commentAnchorQuery` — the composer has usually
 * resolved it already) and posts there, unless `commentRefusal` says no. The
 * outcome says whether it went up and, if not, why — the composer keeps its
 * draft until it did. Single-flight on the same key `ComposerRow` reads (the
 * active panel's path and the scope-local anchor), so the resolution's await
 * is covered too.
 */
export const addCommentAt = (
  file: Pick<DiffFile, "path" | "oldPath" | "displayPath"> | null,
  target: {
    side: Side;
    line: number;
    startLine?: number;
    path?: string | null;
    revs?: { left: string; right: string; leftCommit: string | null };
  },
  body: string,
  mode: CommentMode = "review",
): Promise<CommentOutcome> => {
  const pr = activePr();
  const { path, scope } = useUi.getState();
  const targetPath = target.path ?? file?.displayPath ?? file?.path ?? path ?? "";
  const anchorFile = file ?? { path: targetPath, oldPath: targetPath, displayPath: targetPath };
  return runExclusive(commentKey(pr, targetPath, target.side, target.line), () => {
    const postAt = (anchor: CommentAnchor | null): Promise<CommentOutcome> => {
      const refusal = commentRefusal(anchor, mode, hasPendingReview(pr));
      if (refusal !== null || anchor === null) return refuse(refusal ?? NOT_AT_HEAD_TOAST);
      return addCommentTo(pr, anchor.path, {
        side: anchor.side,
        line: anchor.line,
        ...(anchor.startLine === undefined ? {} : { startLine: anchor.startLine }),
        body,
        mode,
        ...(anchor.commit === undefined ? {} : { commit: anchor.commit }),
        scope,
        target: {
          path: targetPath,
          side: target.side,
          line: target.line,
          startLine: target.startLine,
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
    if (scope === "head") {
      const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));
      const anchor = resolveCommentAnchor(pr, session, scope, anchorFile, target);
      if (!(anchor instanceof Promise)) return postAt(anchor);
    }
    // A line map that fails to load is a failed post like any other.
    return queryClient
      .fetchQuery(commentAnchorQuery(pr, scope, anchorFile, target))
      .then(postAt, (error: unknown) => {
        failureToast("Comment failed", error, {
          label: "Show",
          key: lineDraftKey(targetPath, target.side, target.line, target.startLine),
          run: () =>
            void jumpToFailedLineComment(
              pr,
              scope,
              targetPath,
              target.side,
              target.line,
              target.startLine,
            ),
        });
        return { posted: false, reason: failureText("Comment failed", error) };
      });
  });
};

const addFileCommentTo = async (
  pr: PrRefPayload,
  path: string,
  body: string,
  mode: CommentMode,
): Promise<CommentOutcome> => {
  const at = reviewWriteSeq(pr);
  const targetKey = fileDraftKey(path);
  try {
    const review = await post<ReviewPayload>(prUrl(pr, "/review/comments"), {
      path,
      subjectType: "FILE",
      body,
      mode,
    });
    await adoptReview(pr, at, review);
    dismissToastFor(targetKey);
    if (review.offline) toast(SAVED_OFFLINE_TOAST);
    else if (mode === "single") toast("Comment posted");
    return POSTED;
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
): Promise<CommentOutcome> => {
  const pr = activePr();
  return runExclusive(fileCommentKey(pr, path), () => {
    const headPath = fileHeadPath(pr, path);
    if (headPath === null) return refuse(NOT_AT_HEAD_FILE_TOAST);
    const refusal = commentModes({
      atCommit: false,
      range: false,
      pendingReview: hasPendingReview(pr),
    })[mode];
    if (refusal !== null) return refuse(refusal);
    return addFileCommentTo(pr, headPath, body, mode);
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
const fileHeadPath = (pr: PrRefPayload, scopePath: string): string | null => {
  const { scope } = useUi.getState();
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
export const updateComment = (id: string, body: string): Promise<boolean> => {
  const pr = activePr();
  return runExclusive(editCommentKey(id), async () => {
    const at = reviewWriteSeq(pr);
    try {
      await adoptReview(
        pr,
        at,
        await send<ReviewPayload>("PATCH", prUrl(pr, "/review/comments"), { id, body }),
      );
      return true;
    } catch (error) {
      failureToast("Edit failed", error);
      return false;
    }
  });
};

export const deleteComment = (id: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(deleteCommentKey(id), async () => {
    const at = reviewWriteSeq(pr);
    try {
      await adoptReview(
        pr,
        at,
        await send<ReviewPayload>("DELETE", prUrl(pr, "/review/comments"), { id }),
      );
    } catch (error) {
      failureToast("Delete failed", error);
    }
  });
};

export const adoptOutbox = async (
  entryIds: string[],
  targetPr?: PrRefPayload,
): Promise<ReviewPayload | null> => {
  const pr = targetPr ?? activePr();
  if (!pr) return null;
  const at = reviewWriteSeq(pr);
  try {
    const review = await post<ReviewPayload>(prUrl(pr, "/outbox/adopt"), { entryIds });
    await adoptReview(pr, at, review);
    return review;
  } catch (error) {
    failureToast("Adopt failed", error);
    return null;
  }
};

export const discardOutbox = async (
  entryIds: string[],
  targetPr?: PrRefPayload,
): Promise<ReviewPayload | null> => {
  const pr = targetPr ?? activePr();
  if (!pr) return null;
  const at = reviewWriteSeq(pr);
  try {
    const review = await post<ReviewPayload>(prUrl(pr, "/outbox/discard"), { entryIds });
    await adoptReview(pr, at, review);
    return review;
  } catch (error) {
    failureToast("Discard failed", error);
    return null;
  }
};

/**
 * Replies to a thread. GitHub's semantics: the reply joins an open pending
 * review, or posts immediately when there is none — the refetched payload
 * tells which happened. Returns the refetched payload on success (the inbox
 * gates its reply-and-resolve on it) and null on failure.
 */
const replyToThreadOn = async (
  pr: PrRefPayload,
  threadId: string,
  body: string,
  fallback?: { path: string; side?: Side; line?: number },
): Promise<ReviewPayload | null> => {
  const at = reviewWriteSeq(pr);
  const targetKey = replyDraftKey(threadId);
  try {
    const review = await post<ReviewPayload>(prUrl(pr, "/review/replies"), { threadId, body });
    await adoptReview(pr, at, review);
    // Only success closes the reply box — a failure keeps the text in place.
    // Closes only the reply box that posted, leaving another reply open if the user opened one meanwhile.
    if (isActive(pr)) {
      useUi.setState((state) => (state.replyTo === threadId ? { replyTo: null } : {}));
    }
    dismissToastFor(targetKey);
    if (review.offline) toast(SAVED_OFFLINE_TOAST);
    else toast(review.pending ? "Reply added to pending review" : "Reply posted");
    return review;
  } catch (error) {
    failureToast("Reply failed", error, {
      label: "Show",
      key: targetKey,
      run: () => void jumpToFailedReply(pr, threadId, fallback),
    });
    return null;
  }
};

/**
 * The diff view's thread reply. One key per thread, shared with the inbox's
 * reply gestures below: whichever surface issued it, a thread takes one reply
 * at a time — which is exactly the duplicate the user hit ("I clicked Done,
 * nothing happened, I clicked again, I got two Done comments").
 */
export const replyToThread = (threadId: string, body: string): Promise<ReviewPayload | null> => {
  const pr = activePr();
  const thread = getReviewFor(pr)?.threads.find((t) => t.id === threadId);
  const line = thread ? (thread.line ?? thread.originalLine) : undefined;
  const fallback =
    thread && line !== null && line !== undefined
      ? {
          path: thread.path,
          side: thread.side,
          line,
        }
      : undefined;
  return runExclusive(replyKey(threadId), () => replyToThreadOn(pr, threadId, body, fallback));
};

/**
 * Flips one thread's `isResolved` in `ref`'s cached review — the optimistic
 * half of resolve/unresolve. Surgical (one thread, one flag) rather than
 * stashing and restoring the whole payload, so a rollback can't clobber an
 * unrelated update (a reply's refetched payload) that landed in between.
 */
const patchThreadResolved = (ref: PrRefPayload, threadId: string, resolved: boolean): void => {
  const cached = getReviewFor(ref);
  if (!cached) return;
  setReviewFor(ref, {
    ...cached,
    threads: cached.threads.map((thread) =>
      thread.id === threadId ? { ...thread, isResolved: resolved } : thread,
    ),
  });
};

/**
 * Resolve/unresolve against an explicit PR — for continuations that must keep
 * targeting their ORIGIN PR after an await (see `resolveThreadFromInbox`).
 * Optimistic: the flag flips in the cache before the request, so the thread
 * collapses (and the inbox's queue re-sorts) at click speed rather than after a
 * GitHub round-trip; a failure flips it back and toasts. Unguarded — its two
 * callers below hold `resolveKey(threadId)` for it.
 */
const setThreadResolvedFor = async (
  ref: PrRefPayload,
  threadId: string,
  resolved: boolean,
): Promise<void> => {
  const tail = resolved ? "/review/resolve" : "/review/unresolve";
  patchThreadResolved(ref, threadId, resolved);
  // Captured AFTER the optimistic patch: that patch is this mutation's own
  // provisional write, so it must not read as a competing one.
  const at = reviewWriteSeq(ref);
  try {
    await adoptReview(ref, at, await post<ReviewPayload>(prUrl(ref, tail), { threadId }));
  } catch (error) {
    patchThreadResolved(ref, threadId, !resolved);
    failureToast(`${resolved ? "Resolve" : "Unresolve"} failed`, error);
  }
};

export const setThreadResolved = (threadId: string, resolved: boolean): Promise<void> => {
  const pr = activePr();
  return runExclusive(resolveKey(threadId), () => setThreadResolvedFor(pr, threadId, resolved));
};

const requestReviewerOn = async (pr: PrRefPayload, login: string): Promise<void> => {
  try {
    const result = await post<PrChecksPayload>(prUrl(pr, "/review/reviewers/request"), { login });
    setChecksFor(pr, result);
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
const checksWrites = new Map<string, number>();

/** The PR's checks-cache write count — captured before a request, checked after. */
const checksWriteSeq = (ref: PrRefPayload): number => checksWrites.get(prTabKey(ref)) ?? 0;

const setChecksFor = (ref: PrRefPayload, checks: PrChecksPayload): void => {
  queryClient.setQueryData(checksKey(ref), checks);
  checksWrites.set(prTabKey(ref), checksWriteSeq(ref) + 1);
};

/**
 * Adopts a reviewer/assignee mutation's response as the checks cache —
 * unless another write landed while the request was in flight (`since` is
 * the write count captured just after this mutation's OWN optimistic patch;
 * see the call sites below and `adoptReview`'s doc for why "after our own
 * patch" is the right moment to capture it). Mirrors `adoptReview` exactly:
 * a full snapshot has no principled field-by-field merge against a newer
 * one, so a stale response is discarded in favor of one fresh GET rather
 * than adopted or merged. The cost is bounded — only genuinely overlapping
 * mutations (different logins, racing) ever pay it.
 */
const adoptChecks = async (
  ref: PrRefPayload,
  since: number,
  checks: PrChecksPayload,
): Promise<void> => {
  if (checksWriteSeq(ref) === since) {
    setChecksFor(ref, checks);
    return;
  }
  try {
    setChecksFor(ref, await api<PrChecksPayload>(`${prPath(ref)}/checks`));
  } catch {
    // Keep whatever the newer write left; the next poll reconciles.
  }
};

/**
 * Rolls an optimistic checks-cache patch back to `previous` on a failed
 * mutation — but ONLY if nothing else has written the cache since this
 * mutation's own optimistic patch (`since`, captured the same way `at` is
 * for `adoptChecks`). If something else DID write meanwhile, that write is
 * real server truth from a different, successful mutation — rolling back to
 * `previous` (a snapshot from BEFORE even this mutation's own patch) would
 * silently erase it, the exact bug class this whole scheme exists to avoid.
 * There's nothing to re-read in that case either: unlike `adoptChecks`,
 * a failure carries no new truth to reconcile in, so the cache is simply
 * left as the other mutation's write left it.
 */
const rollbackChecks = (
  ref: PrRefPayload,
  since: number,
  previous: PrChecksPayload | undefined,
): void => {
  if (!previous || checksWriteSeq(ref) !== since) return;
  setChecksFor(ref, previous);
};

/**
 * Optimistically patches the cached `PrChecksPayload` (the header's chip/
 * strip/pill data source — see `queries.ts`'s `useChecks`) and returns the
 * PREVIOUS value for rollback, or `undefined` when there's nothing cached
 * yet to patch (the very first render, before `useChecks` has ever
 * resolved) — in that case the optimistic step is simply skipped; the
 * eventual server response still lands normally. "Where safe" means exactly
 * this: only when a value to roll back TO actually exists. Goes through
 * `setChecksFor`, not a raw cache write, so this provisional write
 * participates in the same ordering `adoptChecks`/`rollbackChecks` enforce.
 */
const patchChecks = (
  pr: PrRefPayload,
  patch: (current: PrChecksPayload) => PrChecksPayload,
): PrChecksPayload | undefined => {
  const current = queryClient.getQueryData<PrChecksPayload>(checksKey(pr));
  if (!current) return undefined;
  setChecksFor(pr, patch(current));
  return current;
};

const addReviewerOn = async (pr: PrRefPayload, login: string): Promise<void> => {
  const previous = patchChecks(pr, (current) => {
    const reviewers = current.review.reviewers.some((reviewer) => reviewer.login === login)
      ? current.review.reviewers
      : [
          ...current.review.reviewers,
          {
            login,
            state: "REQUESTED" as const,
            reviewedCommitOid: null,
            stale: false,
            submittedAt: null,
          },
        ];
    return { ...current, review: withPatchedReviewers(current.review, reviewers) };
  });
  // Captured AFTER the optimistic patch above (same reasoning as
  // `setThreadResolvedFor`'s `at`): that patch is this mutation's own
  // provisional write, so it must not read as a competing one.
  const at = checksWriteSeq(pr);
  try {
    const result = await post<PrChecksPayload>(prUrl(pr, "/review/reviewers"), { login });
    await adoptChecks(pr, at, result);
    toast(`Requested a review from ${login}`);
  } catch (error) {
    rollbackChecks(pr, at, previous);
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

const removeReviewerOn = async (pr: PrRefPayload, login: string): Promise<void> => {
  const previous = patchChecks(pr, (current) => {
    const reviewers = current.review.reviewers.filter((reviewer) => reviewer.login !== login);
    return { ...current, review: withPatchedReviewers(current.review, reviewers) };
  });
  const at = checksWriteSeq(pr);
  try {
    const result = await send<PrChecksPayload>("DELETE", prUrl(pr, "/review/reviewers"), {
      login,
    });
    await adoptChecks(pr, at, result);
    toast(`Removed the review request for ${login}`);
  } catch (error) {
    rollbackChecks(pr, at, previous);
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

const addAssigneeOn = async (pr: PrRefPayload, login: string): Promise<void> => {
  const previous = patchChecks(pr, (current) => ({
    ...current,
    assignees: (current.assignees ?? []).some((assignee) => assignee.login === login)
      ? current.assignees
      : [...(current.assignees ?? []), { login }],
  }));
  const at = checksWriteSeq(pr);
  try {
    const result = await post<PrChecksPayload>(prUrl(pr, "/review/assignees"), { login });
    await adoptChecks(pr, at, result);
    toast(`Assigned ${login}`);
  } catch (error) {
    rollbackChecks(pr, at, previous);
    failureToast("Assign failed", error);
  }
};

/** Assigns `login` to the PR — the assignees popover's typeahead row. */
export const addAssignee = (login: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(assigneeKey(pr, login), () => addAssigneeOn(pr, login));
};

const removeAssigneeOn = async (pr: PrRefPayload, login: string): Promise<void> => {
  const previous = patchChecks(pr, (current) => ({
    ...current,
    assignees: (current.assignees ?? []).filter((assignee) => assignee.login !== login),
  }));
  const at = checksWriteSeq(pr);
  try {
    const result = await send<PrChecksPayload>("DELETE", prUrl(pr, "/review/assignees"), {
      login,
    });
    await adoptChecks(pr, at, result);
    toast(`Unassigned ${login}`);
  } catch (error) {
    rollbackChecks(pr, at, previous);
    failureToast("Unassign failed", error);
  }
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
  pr: PrRefPayload,
  input: MergeRequestBody,
): Promise<MergeResultPayload> => {
  // Remembered BEFORE the request: the SSE event for this operation can arrive
  // before the HTTP answer, or the answer can be lost (async-merge spec §4.5).
  rememberSubmitted(input.clientToken);
  // No optimistic patch, so `at` is simply the count before the request — there is
  // no own provisional write for it to sit after (contrast `addReviewerOn`).
  const at = checksWriteSeq(pr);
  try {
    const result = await post<MergeResultPayload>(prUrl(pr, "/merge"), input);
    await adoptChecks(pr, at, result.checks);
    if (result.operation.state === "merged") {
      // The timeline's merged row. Keyed by the PINNED ref, so a tab switch during
      // the request cannot land this on the new tab's cache (§3.6).
      try {
        setReviewFor(pr, await fetchReview(pr));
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
const deleteHeadBranchOn = async (pr: PrRefPayload): Promise<void> => {
  const at = checksWriteSeq(pr);
  try {
    const result = await post<DeleteBranchResultPayload>(prUrl(pr, "/merge/delete-branch"), {});
    await adoptChecks(pr, at, result.checks);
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
    const result = await post<EnableAutoMergeResultPayload>(prUrl(pr, "/merge/enable-auto"), input);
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
    const result = await post<DisableAutoMergeResultPayload>(prUrl(pr, "/merge/disable-auto"), {});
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
    const result = await post<DequeueResultPayload>(prUrl(pr, "/merge/dequeue"), {});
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

/**
 * Toggles the viewer's reaction on any comment, optimistically: the cache
 * flips immediately, the request follows, and a failure refetches the truth.
 */
const toggleReactionOn = async (
  pr: PrRefPayload,
  subjectId: string,
  content: ReactionContent,
): Promise<void> => {
  const cached = getReviewFor(pr);
  if (!cached) return;
  const remove = viewerHasReaction(
    [...cached.threads.flatMap((thread) => thread.comments), ...cached.conversation].find(
      (comment) => comment.id === subjectId,
    )?.reactions ?? [],
    content,
  );
  setReviewFor(pr, toggleReactionInPayload(cached, subjectId, content));
  try {
    await post(prUrl(pr, "/review/reactions"), { subjectId, content, remove });
  } catch (error) {
    setReviewFor(pr, await fetchReview(pr));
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
    const at = reviewWriteSeq(pr);
    try {
      const review = await post<ReviewPayload>(prUrl(pr, "/review/conversation"), { body });
      await adoptReview(pr, at, review);
      dismissToastFor(conversationDraftKey());
      toast(review.offline ? SAVED_OFFLINE_TOAST : "Comment posted");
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
export const updateConversationComment = (id: string, body: string): Promise<boolean> => {
  const pr = activePr();
  return runExclusive(editCommentKey(id), async () => {
    const at = reviewWriteSeq(pr);
    try {
      await adoptReview(
        pr,
        at,
        await send<ReviewPayload>("PATCH", prUrl(pr, "/review/conversation"), { id, body }),
      );
      return true;
    } catch (error) {
      failureToast("Edit failed", error);
      return false;
    }
  });
};

/** Deletes a conversation (issue) comment — offered only when `viewerCanDelete`. */
export const deleteConversationComment = (id: string): Promise<void> => {
  const pr = activePr();
  return runExclusive(deleteCommentKey(id), async () => {
    const at = reviewWriteSeq(pr);
    try {
      await adoptReview(
        pr,
        at,
        await send<ReviewPayload>("DELETE", prUrl(pr, "/review/conversation"), { id }),
      );
    } catch (error) {
      failureToast("Delete failed", error);
    }
  });
};

/* ---------------------------------------------------------------- notes */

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
): Promise<void> => {
  const pr = activePr();
  return runExclusive(createNoteKey(pr, side, line), async () => {
    const { path } = useUi.getState();
    const file = fileEntry(path);
    if (!file) {
      toast("Select a file first");
      return;
    }
    try {
      const notes = await post<NotesPayload>(prUrl(pr, "/notes"), {
        blobSha: file.blob,
        line,
        side,
        name,
        ...(note ? { note } : {}),
      });
      setNotesFor(pr, notes);
      if (isActive(pr)) closeNoteForm();
    } catch (error) {
      toast(`Note failed: ${message(error)}`);
    }
  });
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
      setNotesFor(
        pr,
        await send<NotesPayload>("PATCH", prUrl(pr, `/notes/${encodeURIComponent(id)}`), patch),
      );
      return true;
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
      setNotesFor(
        pr,
        await send<NotesPayload>("DELETE", prUrl(pr, `/notes/${encodeURIComponent(id)}`)),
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
    names?: { path: string }[];
  },
): Promise<MarkBatchResponse | undefined> => {
  const pr = useUi.getState().pr;
  if (!pr || (changes.length === 0 && (!options?.names || options.names.length === 0))) {
    return undefined;
  }
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));
  if (!session) return undefined;
  // A write names its own scope when it is not the view's: a changed-since-review snippet writes in `since:<oid>` from All changes.
  const scope = options?.scope ?? useUi.getState().scope ?? "head";

  const currentMarksKey = marksKey(pr, marksScopeOf(scope));
  const prevMarks = queryClient.getQueryData<MarksPayload>(currentMarksKey);

  // Require server-provided base and head revisions. When unavailable, do not attempt the write
  // or guess locally; surface as not-ready rather than attempting a doomed write.
  const isHeadScope = !scope || scope === "head";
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
      // The revisions the rows were drawn against: the stored payload's when there is one.
      marks: prevMarks
        ? { base: prevMarks.base, head: prevMarks.head, mode: prevMarks.mode }
        : { base: expectedBase, head: expectedHead, mode: modeOf(useUi.getState()) },
    },
    seq: nextPendingSeq(),
  };
  bumpUndoIntentToken();
  addPending(pr, entry);

  const outcome = await enqueue<MarkBatchResponse>(pr, {
    intent: entry,
    send: (op, epoch) =>
      post<MarkBatchResponse>(
        `${prUrl(pr, "/marks/batch")}?op=${encodeURIComponent(op)}&epoch=${epoch}`,
        {
          scope,
          expectedBase,
          expectedHead,
          changes,
          mode: modeOf(useUi.getState()),
          ...(options?.names ? { names: options.names } : {}),
        },
      ),
    landed: (out) => {
      reviewWriteLanded(pr);
      if (out.kind === "answered") {
        const res = out.answer;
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
      } else if (out.kind === "committed") {
        acknowledge(pr, entry, {
          at: out.committed,
          epoch: out.epoch,
          identities,
        });
        if (out.epoch !== epochOf(pr)) {
          needAll(pr, "fresh");
        } else {
          needAll(pr, out.committed);
        }
        toast("Saved");
      } else if (out.kind === "refused") {
        removePending(pr, entry);
        if (out.code === "stale_mode" || out.code === "stale_revisions") {
          invalidateMarks(pr);
          needAll(pr, "fresh");
        } else {
          failureToast("Mark failed", out.reason);
        }
      } else if (out.kind === "owner") {
        removePending(pr, entry);
        needAll(pr, "fresh");
        toast("Your change wasn't saved: purr restarted. Try again.");
      }
    },
  });

  if (outcome.kind === "refused") {
    throw new Error(outcome.reason);
  }
  if (outcome.kind === "owner") {
    throw new Error("purr restarted");
  }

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

/** What `model`'s rows show as reviewed: its coverage, or nothing while that is unknown. */
const shownCoverage = (model: ReviewModel): Coverage =>
  model.coverage.state === "ready" ? model.coverage.coverage : NO_COVERAGE;

/** `model`'s rows on `side` with a number in `bounds`. */
const rowsIn = (model: ReviewModel, side: Side, bounds: WriteBounds): DiffLine[] =>
  model.hunks.flatMap((hunk) =>
    hunk.lines.filter((line) => {
      const n = side === "LEFT" ? line.oldNumber : line.newNumber;
      return n !== null && n >= bounds.start && n <= bounds.end;
    }),
  );

/** Sends `changes`, pinned to `model`'s revisions. */
const writeOn = async (model: ReviewModel, changes: MarkChange[]): Promise<void> => {
  if (changes.length === 0) return;
  await batchSetMarks(
    changes,
    model.revs ? { expectedBase: model.revs.left, expectedHead: model.revs.right } : undefined,
  );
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
  if (!useUi.getState().pr) return;
  const model = displayedModel(panelId, path);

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
  const { changes } = reviewWrite(
    path,
    rowsIn(model, side, bounds),
    { coverage: shownCoverage(model) },
    { [side]: bounds },
  );
  await writeOn(model, changes);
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
  const model = displayedModel(panelId, path);
  if (!model) return;
  if (pinned && (model.revs?.left !== pinned.left || model.revs?.right !== pinned.right)) return;
  await writeOn(
    model,
    reviewWrite(path, rowsIn(model, side, bounds), { intent: on }, { [side]: bounds }).changes,
  );
};

/** Toggles a displayed hunk reviewed: the toggle rule over its lines to review. */
export const toggleHunkMark = async (
  path: string,
  hunk: DiffHunk,
  panelId?: string,
): Promise<void> => {
  if (!useUi.getState().pr) return;
  const model = displayedModel(panelId, path);
  if (!model) return;
  await writeOn(model, reviewWrite(path, hunk.lines, { coverage: shownCoverage(model) }).changes);
};

/**
 * Marks one changed-since-review snippet hunk reviewed (spec §5.8): the hunk
 * toggle of the since view, written from wherever the panel is. `since` is the
 * group's scope, `since:<oid>`; `path` is the file as that scope's diff lists it.
 */
export const markChangedSinceReviewed = async (
  since: string,
  path: string,
  hunk: DiffHunk,
  diff?: Pick<DiffResponse, "revs"> | null,
): Promise<void> => {
  const pr = useUi.getState().pr;
  if (!pr) return;
  const parsed = parseScope(since);
  if (parsed?.kind !== "since") return;
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));
  if (!session) return;
  const { changes } = reviewWrite(path, hunk.lines, { intent: true });
  if (changes.length === 0) return;
  const diffData =
    diff ??
    queryClient.getQueryData<DiffResponse>(diffKey(pr, since, path, SNIPPET_CONTEXT, false));
  const expectedBase = diffData ? diffData.revs.left : parsed.oid;
  const expectedHead = diffData ? diffData.revs.right : session.head;
  try {
    const res = await batchSetMarks(changes, {
      scope: since,
      expectedBase,
      expectedHead,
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
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(pr));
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
  const { pr, path, focusLine, lineSelection } = useUi.getState();
  if (!pr || !path) return;

  if (lineSelection && lineSelection.path === path && lineSelection.anchor !== lineSelection.head) {
    await toggleLineMark(path, lineSelection.side, lineSelection.head, false);
    return;
  }

  const model = displayedModel(undefined, path);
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
  targetHunk ??= model.hunks[0];
  if (targetHunk) {
    await toggleHunkMark(path, targetHunk);
  }
};

/** How long a jump's target-line highlight stays visible. */
const JUMP_FLASH_MS = 1500;

let jumpDepth = 0;

/**
 * Makes a jump a recorded navigation command (spec 2026-10-05 §2.7): it
 * captures where the reader leaves from, runs the jump (which resolves its own
 * destination), and once the pane acknowledges the landing records the visit
 * for Back/Forward. A jump nested in another's body is part of that one.
 */
const recordedJump =
  <A extends unknown[]>(impl: (...args: A) => void) =>
  (...args: A): void => {
    if (jumpDepth > 0) {
      impl(...args);
      return;
    }
    const departure = capturePlace();
    const tx = beginNav("jump", { record: true, departure });
    jumpDepth++;
    try {
      navMutate(() => impl(...args));
    } finally {
      jumpDepth--;
    }
    // A jump that landed on a line opened its request in `focusAndFlash`.
    const landing = openRequestOf(tx) ?? fileLandingAck(tx, departure);
    if (!landing) {
      endNav(tx, "failed");
      return;
    }
    void landing.then((outcome) => {
      if (outcome === "ok" && isCurrent(tx)) recordVisit(tx);
      endNav(tx, outcome === "ok" ? "landed" : "failed");
    });
  };

/**
 * A jump that landed on a file without a line: a real file-start reveal, acknowledged by
 * the pane or section that shows it. Null when the jump changed nothing (it did not land).
 */
const fileLandingAck = (tx: NavTx, departure: Place | null): Promise<AckOutcome> | null => {
  const { pr, scope, path, panels } = useUi.getState();
  if (!pr || !path) return null;
  const moved =
    !departure ||
    departure.scope !== scope ||
    departure.path !== path ||
    departure.panelId !== panels.active;
  if (!moved) return null;
  const { id, outcome } = openRequest(tx, "file");
  useUi.setState({
    revealRequest: {
      prTab: prTabKey(pr),
      panelId: panels.active,
      path,
      scroll: "file-start",
      token: tx.token,
      id,
    },
  });
  return outcome;
};

/**
 * Focuses a gutter line and briefly flashes it — the shared tail of every
 * "jump to a line" action (notes, pending comments, search results). Callers
 * are responsible for getting the right file/scope open FIRST; this only
 * handles the focus+flash, which `DiffPane`'s scroll-into-view effect reacts to.
 * Inside a recorded jump it also opens the jump's landing request, from the
 * state the jump has just set (spec 2026-10-05 §2.7).
 */
export const focusAndFlash = (side: Side, line: number): void => {
  const tx = currentNav();
  const { pr, path, panels } = useUi.getState();
  if (tx?.kind === "jump" && pr && path) {
    const { id } = openRequest(tx, "line");
    useUi.setState({
      revealRequest: {
        prTab: prTabKey(pr),
        panelId: panels.active,
        path,
        scroll: "line",
        target: `${side}:${String(line)}`,
        token: tx.token,
        id,
      },
    });
  }
  flashLine(side, line);
};

/** Focuses a gutter line and flashes it; the command that asked owns any landing request. */
export const flashLine = (side: Side, line: number): void => {
  focusOn(side, line);
  const key = `${side}:${line}`;
  useUi.setState({ flashLine: key });
  setTimeout(() => {
    if (useUi.getState().flashLine === key) useUi.setState({ flashLine: null });
  }, JUMP_FLASH_MS);
};

/**
 * Takes the reviewer back to where an undone action happened (spec §7.2).
 * The server already resolved the place as the PR stands now — All changes
 * once the action's own scope no longer holds the file, the line re-mapped
 * and left out once it is gone — so this only goes there, through the same
 * helpers as every other jump. Only for the PR on screen.
 */
const jumpToUndoLocation = recordedJump((pr: PrRefPayload, location: UndoLocation): void => {
  if (!isActive(pr)) return;
  switchScope(location.scope);
  selectFile(location.path);
  // Same as every jump: a collapsed large/generated diff must load to flash.
  loadLargeDiff(location.path);
  if (location.side !== undefined && location.line !== undefined) {
    focusAndFlash(location.side, location.line);
  }
});

type SinceGroup = ChangedSinceReviewEntry["groups"][number];

/**
 * Opens a changed-since-review group in its since view (spec §5.8): the file
 * selected and the first listed row focused. `path` is the file as that scope
 * lists it (a rename's new path), when the snippet's diff has loaded.
 */
export const openChangedSince = (group: SinceGroup, path: string = group.path): void => {
  closeSinceNotice();
  switchScope(group.since);
  selectFile(path);
  // Same as every jump: a collapsed large/generated diff must load to flash.
  loadLargeDiff(path);
  const first = group.rows[0];
  if (first) focusAndFlash(first.side, first.start);
};

/**
 * Opens a file in All changes from the changed-since-review notice.
 */
export const openChangedSinceHead = (path: string): void => {
  closeSinceNotice();
  if (useUi.getState().scope !== "head") switchScope("head");
  selectFile(path);
  loadLargeDiff(path);
};

/**
 * Opens a moved-since-review witness's source at its since:R view.
 * Scrolls to the mapped line only when the client can map it — otherwise opens at the file.
 */
export const openSinceSource = async (witness: MovedSinceReview): Promise<void> => {
  const pr = useUi.getState().pr;
  const session = getSession();
  const scope = `since:${witness.reviewedAt}`;
  switchScope(scope);
  selectFile(witness.source.path);
  loadLargeDiff(witness.source.path);

  let mappedLine: number | null = null;
  const view =
    session?.ranges?.[scope] ??
    (pr ? queryClient.getQueryData<RangeViewPayload>(rangeViewKey(pr, scope)) : undefined);
  if (view) {
    if (view.left === witness.reviewedAt) {
      mappedLine = witness.source.startLine;
    } else if (view.left && pr) {
      try {
        const lineMap = await fetchLineMap(
          pr,
          { rev: witness.reviewedAt, path: witness.source.path },
          { rev: view.left, path: witness.source.path },
        );
        if (lineMap.status === "same") {
          mappedLine = witness.source.startLine;
        } else if (lineMap.status !== "absent") {
          mappedLine = mapLine(lineMap.hunks, witness.source.startLine);
        }
      } catch {
        // Line map unavailable
      }
    }
  }

  if (mappedLine !== null) {
    focusAndFlash("LEFT", mappedLine);
  }
};

/**
 * Jumps to a note from anywhere: prefers staying in the CURRENTLY open
 * scope when that scope already shows the note's blob (no pointless scope
 * switch — and this is what keeps a jump consistent with which scope the
 * chip itself rendered in, per `useNoteGroups`' blob matching), falling
 * back to `resolved`'s scope only when the current one doesn't have it.
 * Opens (and tree-expands) the file, focuses the line, and briefly flashes
 * it. A stale note (no known blob match anywhere) toasts instead of
 * jumping — there is nowhere to go.
 *
 * `split` (ctrl/⌘-click or middle-click on the jump button, via
 * `isSplitClick`) opens the target in a NEW split panel — which
 * `openSplitPanel` also activates, so the flash/focus/scroll below land on
 * it — instead of repointing the active one.
 */
export const jumpToNote = recordedJump(
  (note: NotePayload, options: { split?: boolean } = {}): void => {
    if (!note.resolved) {
      toast("This note's line no longer exists in any known commit — it may still be stale");
      return;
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
    // Through `switchScope`, so the scope being left remembers where it was —
    // the note's own file is then the explicit target below, which overrides
    // whatever the scope being entered remembered.
    switchScope(scope);
    if (options.split) openSplitPanel(path);
    else setActivePanelPath(path);
    expandAncestors(path);
    // The flash target must actually render: a collapsed-by-default
    // large/generated diff is auto-loaded by the jump (no-op otherwise).
    loadLargeDiff(path);
    focusAndFlash(note.side, note.line);
  },
);

/**
 * Jumps to a moved code location (source or target) in the current review scope:
 * selects the file, expands ancestors, loads large diff if gated,
 * and focuses+flashes the line. Preserves current review scope.
 */
export const jumpToMoveLocation = recordedJump(
  (location: MoveLocation, side: Side, options: { split?: boolean } = {}): void => {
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
    if (options.split) openSplitPanel(targetPath);
    else selectFile(targetPath);
    expandAncestors(targetPath);
    loadLargeDiff(targetPath);
    focusAndFlash(side, location.startLine);
  },
);

/**
 * Jumps to a CI check annotation: selects the file, expands ancestors,
 * loads large diff if gated, and focuses+flashes the line (on the RIGHT side).
 */
export const jumpToAnnotation = recordedJump(
  (annotation: CheckAnnotationPayload, options: { split?: boolean } = {}): void => {
    const session = getSession();
    const currentScope = useUi.getState().scope;
    const targetPath = session
      ? pathAtScope(session, currentScope, annotation.path)
      : annotation.path;
    if (options.split) openSplitPanel(targetPath);
    else selectFile(targetPath);
    expandAncestors(targetPath);
    loadLargeDiff(targetPath);
    // The annotation's lines are the PR head's. Only a view whose right side IS
    // the head can flash that row directly; any other scope numbers the file
    // differently (the line map decides where, if anywhere, it lands), so there
    // the file opens and its band/card — or its not-in-view entry — says where.
    // Whether this view's right side is the head is the server's answer (the
    // scope's payload names both), not something to re-resolve here.
    const { pr } = useUi.getState();
    const view = pr
      ? queryClient.getQueryData<CheckAnnotationsPayload>(checkAnnotationsKey(pr, currentScope))
      : undefined;
    if (view && view.view === view.head) {
      focusAndFlash("RIGHT", annotation.endLine);
    }
  },
);

/**
 * Jumps to a dependency change item: selects the file, expands ancestors,
 * loads large diff if gated, and focuses+flashes the line (on the RIGHT side).
 */
export const jumpToDependencyItem = recordedJump((item: DependencyChangeItem): void => {
  selectFile(item.path);
  expandAncestors(item.path);
  loadLargeDiff(item.path);
  focusAndFlash("RIGHT", item.line);
});

/* ---------------------------------------------------------------- blame */

/**
 * Every OTHER fixed overlay panel (Notes/Search/Inbox all share the same
 * top-right position, and nothing today closes one when another opens —
 * see NIT (d) on the Blame layer's review). Opening Blame from the gutter
 * is the first of these that's reachable from deep inside the diff itself
 * while any of the others might already be up, so it's the one that closes
 * its siblings rather than stacking on top of them; the pre-existing
 * Notes/Search/Inbox mutual collision is untouched.
 */
const closeOtherPanels = (): void => {
  useUi.setState({ notesPanelOpen: false, searchPanelOpen: false, inboxOpen: false });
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
  if (useUi.getState().blamePanelOpen) {
    closeBlame();
    return;
  }
  if (Date.now() - blameClosedAt < 100) {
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
  if (!session?.commits.some((commit) => commit.oid === oid)) return;
  switchScope(oid);
};

/**
 * Jumps to a pending comment from the ReviewBar drawer: opens the file in
 * single-file view and focuses+flashes its line. GH-like: the drawer sits over
 * the diff, so jumping out of it closes it.
 *
 * Pending comments anchor to the head diff (they are lines of the review being
 * written), so this lands in the head scope like the inbox and search jumps do
 * — from a single-commit scope the same line number regularly isn't in view at
 * all, which used to dead-end in "Target line not visible". The scope being
 * left remembers its place on the way out.
 *
 * Uses `setActivePanelPath` rather than `selectFile`, exiting folder view
 * unconditionally (same as `jumpToNote` above): the single-file view is
 * the predictable flash/scroll target — a folder-view jump would depend on
 * the target section being mounted (virtualization) and on the flash row
 * being unique across sections.
 */
export const jumpToPendingComment = recordedJump((path: string, side: Side, line: number): void => {
  useUi.setState({ drawerOpen: false });
  switchScope("head");
  setActivePanelPath(path);
  expandAncestors(path);
  // Same as jumpToNote: a collapsed large/generated diff must load to flash.
  loadLargeDiff(path);
  focusAndFlash(side, line);
});

const revealFailedLineComment = recordedJump(
  (path: string, side: Side, line: number, startLine?: number): void => {
    if (path) {
      setActivePanelPath(path);
      expandAncestors(path);
      loadLargeDiff(path);
    }
    focusAndFlash(side, line);
    useUi.setState({
      composer: { path, side, line, ...(startLine !== undefined ? { startLine } : {}) },
      focusLine: `${side}:${line}`,
      lineSelection: startLine !== undefined ? { path, side, anchor: startLine, head: line } : null,
      noteForm: null,
    });
  },
);

/**
 * Jumps to the anchor of a failed line comment and reopens its composer with the kept draft.
 */
export const jumpToFailedLineComment = async (
  pr: PrRefPayload,
  scope: string,
  path: string,
  side: Side,
  line: number,
  startLine?: number,
): Promise<void> => {
  if (!isActive(pr)) openTab(pr);
  useUi.setState({ drawerOpen: false });
  let targetScope = scope || "head";
  const session = getSessionFor(pr);
  if (session && !isFetchedScope(targetScope) && !knownScopes(session).has(targetScope)) {
    toast(`Commit ${targetScope.slice(0, 7)} is no longer in this PR — showing All changes`);
    targetScope = "head";
  }
  switchScope(targetScope);
  if (isFetchedScope(targetScope) && session && !rangeViewOf(session, targetScope)) {
    try {
      const payload = await queryClient.fetchQuery(rangeViewQuery(pr, targetScope));
      viewLanded(pr, targetScope, payload);
    } catch {
      // A fetch failure is reported by ensureRangeView's own query path.
    }
  }
  revealFailedLineComment(path, side, line, startLine);
};

/**
 * Jumps to the file of a failed file comment and reopens its file composer with the kept draft.
 */
export const jumpToFailedFileComment = recordedJump((pr: PrRefPayload, path: string): void => {
  if (!isActive(pr)) openTab(pr);
  useUi.setState({ drawerOpen: false });
  switchScope("head");
  if (path) {
    setActivePanelPath(path);
    expandAncestors(path);
    loadLargeDiff(path);
  }
  openFileComposer(path);
});

/** The widest step `x` (cycleContext) cycles to — guarantees every line in a file is rendered. */
const FULL_FILE_CONTEXT = CONTEXT_STEPS[CONTEXT_STEPS.length - 1] ?? 100000;

/**
 * Jumps to a search result. The search searched `scope`; when that isn't the
 * view's scope the reader chose it, so the view switches to it, keeping the
 * hit's file over what the scope remembers, also when its range view lands
 * later. Routing is by result kind and the server's
 * answers only: add/del/context rows are rows of the scope's diff; a `repo`
 * hit opens in the diff when the server says its file is in it, and
 * otherwise as the file at the revision searched (`revs.right`), where git
 * grep found it. `context` and `repo` lines can sit outside the rendered
 * hunks, so they widen to the full file first. A blob jump returns before
 * `focusAndFlash` on purpose: `openBlobPanel` sets the panel's line and
 * `focusLine` itself.
 */
export const jumpToSearchResult = recordedJump(
  (
    result: SearchResult,
    {
      scope,
      revs,
      split = false,
    }: { scope: string; revs: { left: string; right: string }; split?: boolean },
  ): void => {
    useUi.setState({ searchPanelOpen: false });
    if (useUi.getState().scope !== scope) switchScope(scope);
    if (result.kind === "repo" && result.inDiff !== true) {
      openBlobPanel(result.path, revs.right, result.line);
      return;
    }
    const side: Side = result.side ?? "RIGHT";
    if (result.kind === "context" || result.kind === "repo") {
      // An OVERRIDE, not the pref: the jump needs the target line rendered; the
      // user did not ask to read every file at full context from now on.
      useUi.setState({ contextOverride: FULL_FILE_CONTEXT });
    }
    if (split) openInSplit(result.path);
    else selectFile(result.path);
    // Same as jumpToNote: a collapsed large/generated diff must load to flash.
    loadLargeDiff(result.path);
    focusAndFlash(side, result.line);
  },
);

/* ----------------------------------------------------------- review inbox */

/**
 * Jumps from the review inbox to a thread's anchor in the diff. Threads are
 * PR-level, anchored at head — so this switches to the head scope when
 * needed (like pending-comment and search jumps) and widens the context to
 * full-file: an anchor regularly sits on a context line beyond the tab's
 * context setting, and its row type isn't known here (see
 * `jumpToSearchResult`, which widens for the same reason). Lands in
 * single-file view like `jumpToPendingComment` — the predictable
 * flash/scroll target. `split` (⌘/ctrl-click) opens a new split panel. The
 * inbox itself stays open: stepping through the queue is the point.
 */
export const jumpToThread = recordedJump(
  (thread: ReviewThreadPayload, options: { split?: boolean; scope?: string } = {}): void => {
    const session = getSession();
    const isEarlierCommit =
      thread.originalCommit !== null &&
      thread.originalCommit !== session?.head &&
      session?.commits.some((c) => c.oid === thread.originalCommit);
    const isOutdatedOnKnownCommit =
      thread.isOutdated &&
      thread.originalCommit !== null &&
      session?.commits.some((c) => c.oid === thread.originalCommit);

    const defaultScope = isOutdatedOnKnownCommit
      ? formatScope({ kind: "since", oid: thread.originalCommit! })
      : isEarlierCommit
        ? thread.originalCommit!
        : "head";

    const targetScope = options.scope ?? defaultScope;
    // The jump is to read this thread: it must not land on a collapsed summary.
    expandThread(thread.id);

    const targetPath =
      session && targetScope !== "head"
        ? pathAtScope(session, targetScope, thread.path)
        : thread.path;

    const targetLine =
      targetScope !== "head" ? (thread.originalLine ?? thread.line) : threadAnchorLine(thread);

    // A file-level thread has no line to flash, but the file itself is still a
    // valid jump target — GitHub opens the file header, not nothing. An
    // OUTDATED thread with no resolvable anchor goes nowhere.
    if (targetLine === null && thread.subjectType !== "FILE") {
      if (!thread.isOutdated) {
        toast("This thread has no line anchor — nothing to jump to");
        return;
      }
      toast(
        "Outdated thread — its line is not in the current diff; see the file's “not in this view” block",
      );
    }
    switchScope(targetScope);
    // As in `jumpToSearchResult`: a transient widening, never the durable pref.
    useUi.setState({ contextOverride: FULL_FILE_CONTEXT });
    if (options.split) openSplitPanel(targetPath);
    else setActivePanelPath(targetPath);
    expandAncestors(targetPath);
    // Same as every jump: a collapsed large/generated diff must load to flash.
    loadLargeDiff(targetPath);
    const parsedScope = parseScope(targetScope);
    const isSince =
      thread.originalCommit !== null &&
      (targetScope === `since:${thread.originalCommit}` ||
        (parsedScope?.kind === "since" && parsedScope.oid === thread.originalCommit));
    const targetSide = isSince ? "LEFT" : thread.side;
    if (targetLine !== null) focusAndFlash(targetSide, targetLine);
  },
);

/** Jumps to the exclusive `since:<originalCommit>` scope comparing the commented revision to HEAD. */
export const jumpToChangesSince = recordedJump(
  (thread: ReviewThreadPayload, options: { split?: boolean } = {}): void => {
    if (!thread.originalCommit) return jumpToThread(thread, options);
    jumpToThread(thread, {
      ...options,
      scope: formatScope({ kind: "since", oid: thread.originalCommit }),
    });
  },
);

/** Jumps directly to the historical commit the comment was drafted against. */
export const jumpToOriginalCommit = recordedJump(
  (thread: ReviewThreadPayload, options: { split?: boolean } = {}): void => {
    if (!thread.originalCommit) return jumpToThread(thread, options);
    const session = getSession();
    const commit = lastTouchingCommit(session, thread.originalCommit, thread.path);
    const targetScope = commit ? commit.oid : thread.originalCommit;
    jumpToThread(thread, { ...options, scope: targetScope });
  },
);

/**
 * Jumps to the thread of a failed reply and reopens the reply box with the kept draft.
 */
export const jumpToFailedReply = async (
  pr: PrRefPayload,
  threadId: string,
  fallback?: { path: string; side?: Side; line?: number },
): Promise<void> => {
  if (!isActive(pr)) openTab(pr);
  useUi.setState({ drawerOpen: false });
  let review = getReviewFor(pr);
  if (!review) {
    try {
      review = await queryClient.fetchQuery({
        queryKey: reviewKey(pr),
        queryFn: () => fetchReview(pr),
      });
    } catch {
      // Review fetch failure is swallowed here; caller handles missing thread.
    }
  }
  const thread = review?.threads.find((t) => t.id === threadId);
  if (thread) {
    jumpToThread(thread);
    useUi.setState({ replyTo: threadId });
    return;
  }
  if (fallback?.path && fallback?.line !== undefined) {
    toast("That thread is no longer on this pull request — showing its line");
    jumpToPendingComment(fallback.path, fallback.side ?? "RIGHT", fallback.line);
  } else {
    toast("That thread is no longer on this pull request");
  }
};

/**
 * Opens the conversation pane for a failed conversation comment and focuses its composer.
 */
export const jumpToFailedConversationComment = (pr: PrRefPayload): void => {
  if (!isActive(pr)) openTab(pr);
  focusConversationReply();
};

/**
 * Resolves a thread from the inbox and auto-advances the cursor to the next
 * unresolved thread in queue order (the design's one non-negotiable trick).
 * `setThreadResolved` never throws — failure (offline included: resolves
 * have no outbox) is detected by the cache still holding the thread
 * unresolved, in which case the cursor stays put. `ref` defaults to the PR
 * active at entry; continuations that already awaited (reply-and-resolve)
 * pass their own captured origin ref instead.
 */
const resolveFromInboxOn = async (pr: PrRefPayload, thread: ReviewThreadPayload): Promise<void> => {
  await setThreadResolvedFor(pr, thread.id, true);
  if (!isActive(pr)) return;
  const review = getReviewFor(pr);
  const updated = review?.threads.find((entry) => entry.id === thread.id);
  if (!review || !updated?.isResolved) return;
  const { inboxFilter } = useUi.getState();
  setInboxCursor(nextUnresolvedAfter(inboxItems(review.threads, inboxFilter), updated));
};

/**
 * Guarded at THIS level rather than around the inner resolve, so a double-click
 * (or `e` pressed twice) can't run the auto-advance twice: the duplicate rides
 * this whole gesture's promise. Shares `resolveKey` with `setThreadResolved`, so
 * the diff view's Resolve button and the inbox's are one mutation.
 */
export const resolveThreadFromInbox = (
  thread: ReviewThreadPayload,
  ref?: PrRefPayload,
): Promise<void> => {
  const pr = ref ?? activePr();
  return runExclusive(resolveKey(thread.id), () => resolveFromInboxOn(pr, thread));
};

/**
 * The inbox's reply, optionally resolving in the same gesture ("Reply &
 * resolve", and "Done" with a canned body). The resolve only runs when the
 * reply actually succeeded. Offline, the reply lands in the server's outbox
 * but resolving needs GitHub (no outbox) — it is SKIPPED with one honest
 * toast rather than letting the 503's offline toast stomp the "saved
 * locally" one, which would read as the reply having failed. Returns whether
 * the REPLY succeeded — the composer closes only then (house convention: a
 * failure keeps the typed text in place).
 */
const replyFromInboxOn = async (
  pr: PrRefPayload,
  thread: ReviewThreadPayload,
  body: string,
  options: { resolve?: boolean },
): Promise<boolean> => {
  const line = thread.line ?? thread.originalLine;
  const fallback =
    line !== null && line !== undefined
      ? {
          path: thread.path,
          side: thread.side,
          line,
        }
      : undefined;
  const review = await replyToThreadOn(pr, thread.id, body, fallback);
  if (!review) return false;
  if (!options.resolve) return true;
  if (review.offline) {
    toast("Reply saved locally — resolve skipped, it needs GitHub");
    return true;
  }
  await resolveThreadFromInbox(thread, pr);
  return true;
};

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
): Promise<boolean> => {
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
const waitOutFinisher = async (repo: string): Promise<boolean> => {
  const deadline = Date.now() + FINISHER_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, FINISHER_POLL_MS));
    const clone = await fetchCloneState(repo).catch(() => null);
    if (!clone) return true;
    if (!(clone.state === "deepening" && clone.finishing)) return true;
  }
  return false;
};

/** The toast a manual refresh shows while it runs. */
const REFRESHING_TOAST = "Refreshing…";

const refreshPr = async (
  pr: PrRefPayload,
  retryWhenBusy = true,
  options?: { quiet?: boolean },
): Promise<void> => {
  if (!options?.quiet) toast(REFRESHING_TOAST);
  let refreshed: SessionPayload;
  const gen = modeGen();
  try {
    refreshed = await post<SessionPayload>(prUrl(pr, "/refresh"));
  } catch (error) {
    // `clone_busy` is neither offline nor a failure: nothing was attempted,
    // because this repo's history download is in its closing fetch and holds the
    // clone. "Refresh failed" was wrong on both counts — nothing failed, and the
    // very same request works the moment that fetch ends. So say what is
    // happening, and run it then, once.
    if (isCloneBusyError(error) && retryWhenBusy) {
      toast(CLONE_BUSY_REFRESH_TOAST);
      if (await waitOutFinisher(`${pr.owner}/${pr.repo}`)) return refreshPr(pr, false, options);
      toast(CLONE_BUSY_GAVE_UP_TOAST);
      return;
    }
    // Offline (the server refuses to rebuild a session it can't fetch) or a
    // real failure — either way the current session stays usable as-is.
    failureToast("Refresh failed", error);
    return;
  }
  adoptServerSession(queryClient, pr, refreshed, gen);
  // The server just reset this PR's poller baseline to the rebuilt session —
  // clear the badge now rather than waiting for the next 30s status poll.
  queryClient.setQueryData(statusKey(pr), {
    changed: false,
    headMoved: false,
    baseMoved: false,
    updatedAt: "",
  });
  void queryClient.invalidateQueries({ queryKey: statusKey(pr) });
  // The checks cache is the header's PREFERRED source (`checks?.… ?? pr.…`
  // in Header.tsx), so a payload the poller observed BEFORE this rebuild
  // would keep overriding the fresh session — a PR merged externally showed
  // "Up to date" beside a stale "open" chip for up to a 30s poll tick. Seed
  // it from the just-rebuilt session (the same shape the server's GET checks
  // serves, per-PR keyed like statusKey above), then invalidate so the
  // poller's own next observation still takes over.
  const refreshedChecks: PrChecksPayload = {
    checks: refreshed.pr.checks,
    review: refreshed.pr.review,
    lifecycle: refreshed.pr.lifecycle,
    prState: refreshed.pr.state,
    isDraft: refreshed.pr.isDraft,
  };
  // Through `setChecksFor`, not a raw cache write: a refresh racing an
  // in-flight add/remove reviewer/assignee mutation must count as a write
  // too, so that mutation's `adoptChecks`/`rollbackChecks` (see their doc)
  // correctly detects this newer snapshot and re-reads instead of clobbering it.
  setChecksFor(pr, refreshedChecks);
  void queryClient.invalidateQueries({ queryKey: checksKey(pr) });
  // Annotations are keyed by head + completed checks, so an explicit refresh is
  // the only way to retry one whose read failed.
  void queryClient.invalidateQueries({ queryKey: checkAnnotationsPrefix(pr) });
  // Moves are keyed by scope alone and computed only when asked, so nothing
  // else asks about a head this refresh moved: the banner went on "Checking
  // for moved code…" against the old head's moves until a reload. Not
  // awaited: the banner shows the detection while it runs.
  void queryClient.invalidateQueries({ predicate: refreshedBy(pr, ["moves"]) });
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
    // A review-data failure keeps the previously loaded threads and is
    // reported, never silently swapped for an empty payload. Landing last, the
    // review can mount excerpt and placement queries the invalidations below
    // never saw; the refresh isn't done until those land too.
    fetchReview(pr).then(
      async (review): Promise<null> => {
        setReviewFor(pr, review);
        await settleReviewMountedReads(pr);
        return null;
      },
      (error: unknown): Error => (error instanceof Error ? error : new Error(String(error))),
    ),
    // The panes' scoped diffs, by the same rule as moves above, and this PR's
    // review-inbox excerpts: head-only full-context diffs on their own keys,
    // which never refetch on their own (staleTime Infinity), so a refreshed
    // head would otherwise leave them slicing the old diff forever.
    queryClient.invalidateQueries({ predicate: refreshedBy(pr, ["diff"]) }),
    queryClient.invalidateQueries({ queryKey: excerptPrefix(pr) }),
    // Marks are review state, not derived from a resolution: they change while
    // a scope's revs stay put (another window marking, a missed event), so a
    // refresh re-reads every scope's for this PR.
    queryClient.invalidateQueries({ queryKey: marksPrefix(pr) }),
    // Moved-since-review witnesses compare reviewed revisions with head.
    queryClient.invalidateQueries({ queryKey: movedSinceReviewKey(pr) }),
    // THIS PR's two placement lookups, which the panes cache forever (blobs are
    // immutable, so `staleTime: Infinity`, `retry: false`): a FAILED one
    // otherwise sticks for the life of the tab, which is exactly what the
    // unplaced block's "refresh the PR" points at. Invalidated, not reset, and
    // never across other tabs — see `invalidatePlacementFetches`.
    invalidatePlacementFetches(pr),
    markRefreshSeen(pr),
  ]);
  if (commentsError) {
    toast(`Refresh failed: ${commentsError.message}`);
  } else if (!options?.quiet) {
    // "Up to date" says the least: a toast that came up during the refresh — a
    // commit scope it dropped, a carry-over — stays.
    const shown = useUi.getState().toast?.message;
    if (shown === undefined || shown === REFRESHING_TOAST) toast("Up to date");
  }
};

/**
 * An explicit Refresh is "I've seen it" — advance the tab watermark too
 * (design §4.3). The server's own refresh route just reset the poller's
 * baseline (and cleared its event ring, see `Poller.track`'s doc) to this
 * exact rebuild, so a direct `GET .../activity` for just this PR is the
 * authoritative updatedAt/headOid to mark seen — reading it spends no `gh`
 * call (in-memory poller state) and avoids needing `updatedAt` threaded
 * through `SessionPayload` just for this one comparison. Best-effort: a
 * failure here just leaves the previous mark, worth at most one stale dot.
 */
const markRefreshSeen = async (pr: PrRefPayload): Promise<void> => {
  try {
    const key = prTabKey(pr);
    const activity = await api<Record<string, PrActivityPayload>>(
      `/api/activity?prs=${encodeURIComponent(key)}`,
    );
    const entry = activity[key];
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

/**
 * What a refresh of `pr` re-asks among its caches of `kinds` that derive
 * from a scope's resolution alone (diffs, moves; each keyed
 * `[kind, prKey, scope, …]`): the head scope's, which a refresh may have
 * moved, and failed ones, which nothing else retries. Every other scope's
 * follow its own resolution token: the view-moved reaction refreshes them
 * when the refreshed session or view says they moved, so refreshing them
 * here too fetched them twice. Other PRs' wait for their own refresh.
 */
const refreshedBy =
  (pr: PrRefPayload, kinds: readonly string[]) =>
  (query: Query): boolean =>
    kinds.includes(String(query.queryKey[0])) &&
    query.queryKey[1] === prQueryKey(pr) &&
    (query.queryKey[2] === "head" || query.state.status === "error");

/** A whole-PR rebuild: one at a time per PR (the header button stays disabled
 * meanwhile), and a second click can't kick off a competing rebuild. */
export const refresh = (): Promise<void> => {
  const pr = activePr();
  return runExclusive(refreshKey(pr), () => refreshPr(pr));
};

/**
 * Fetches this PR's FAILED thread-placement lookups again — the unplaced
 * block's "Retry", for the line map or context rows a blip (or a restarted
 * server) lost. Single-flighted per PR like every other gesture here: the
 * button lives in a live region that re-renders as results land, so a
 * double-click would otherwise fire a second round of requests. Successful
 * ranges are left alone (`retryFailedPlacementFetches`), so nothing already
 * on a row leaves it.
 */
export const retryThreadPlacement = (): Promise<void> => {
  const pr = activePr();
  return runExclusive(placementRetryKey(pr), () => retryFailedPlacementFetches(pr));
};

/**
 * Saves the pending review's overall body (creating the review if needed).
 *
 * `ref` pins the target PR for callers that decided WHICH review they were
 * editing earlier than they were able to save it — an attachment upload
 * settling after the user switched PRs would otherwise resolve `activePr()`
 * late and write the body onto the wrong pending review. The single-flight
 * key is derived from that same resolved PR, so a pinned save and a live one
 * only share a key when they really are the same review.
 */
export const setReviewBody = (body: string, ref?: PrRefPayload): Promise<void> => {
  const pr = ref ?? activePr();
  return runExclusive(reviewBodyKey(pr), async () => {
    const at = reviewWriteSeq(pr);
    try {
      await adoptReview(pr, at, await post<ReviewPayload>(prUrl(pr, "/review/body"), { body }));
    } catch (error) {
      failureToast("Saving the review body failed", error);
    }
  });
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
    const result = await post<SubmitResult>(prUrl(pr, "/review/submit"), { event, body });
    toast(`Review submitted (${result.state?.toLowerCase() ?? "ok"})`);
    if (isActive(pr)) useUi.setState({ drawerOpen: false });
    await runExclusive(refreshKey(pr), () => refreshPr(pr, true, { quiet: true }));
  });
};

/** Discards the pending review — every unsubmitted comment with it. */
export const discardReview = (): Promise<void> => {
  const pr = activePr();
  return runExclusive(discardKey(pr), async () => {
    const at = reviewWriteSeq(pr);
    await adoptReview(pr, at, await send<ReviewPayload>("DELETE", prUrl(pr, "/review")));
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
    if (state.dir !== null) {
      if (next < 100000) {
        void fetchBulkDiff(state.pr, state.scope, next, state.hideWhitespace);
      }
    } else if (state.path && next < 100000) {
      prefetchFullDiff(state.pr, state.scope, state.path, state.hideWhitespace);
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

export { acknowledgeMergeOperation };
