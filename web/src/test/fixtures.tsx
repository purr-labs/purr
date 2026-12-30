import { EMPTY_VISITS } from "../lib/visitList.ts";
import {
  PROVIDER_CAPABILITY_NAMES,
  type ProviderCapabilities,
  type ProviderCapability,
} from "@purr/api-types";
import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import { LucideProvider } from "lucide-react";
import { expect, vi } from "vitest";
import { queryClient } from "../queryClient.ts";
import { actingKey, installPrScope, type ActingAnswer } from "../queries/acting.ts";
import { OpenTabRevisionsProvider, PrRevisionProvider } from "../components/PrRevisionProvider.tsx";
import { WalkProvider } from "../components/walk/WalkProvider.tsx";
import type {
  CheckAnnotationsPayload,
  CheckStatusPayload,
  ChecksRollupPayload,
  ChurnPayload,
  CommitView,
  ConnectivityPayload,
  ConversationCommentPayload,
  FileView,
  MarksPayload,
  NotePayload,
  NotesPayload,
  LastReviewPayload,
  MentionablePayload,
  PrChecksPayload,
  PrLifecyclePayload,
  PrRefPayload,
  MergeBoxPayload,
  MergeOperationView,
  MergeReadPayload,
  PrStatusPayload,
  RangeViewPayload,
  ReviewCommentPayload,
  ReviewerStatusPayload,
  ReviewPayload,
  ReviewStatePayload,
  ReviewThreadPayload,
  SearchResponse,
  SearchResult,
  SessionPayload,
  TimelineEventPayload,
  DiffResponse,
  DependencyChangesPayload,
  PrLocated,
  ArtifactContentPayload,
  ArtifactSummary,
  ArtifactsPayload,
  ArtifactVersionRef,
} from "@purr/api-types";
import { parsePrApiPath } from "@purr/api-types";

import { defaultSortDirection, EMPTY_FILE_FILTER } from "../lib/files.ts";
import { scopeRevs, sinceScopeOf } from "../lib/scope.ts";
import { markPrefetchedRangeScope } from "../lib/reviewDemand.ts";
import type { EditSource } from "../lib/sameEdits.ts";
import { captureWriteBinding } from "../api.ts";
import { resetActionLatches } from "../actions.ts";
import { resetReviewOwners } from "../lib/reviewOwners.ts";
import { resetReviewQueue } from "../lib/reviewQueue.ts";
import { resetReviewDemandForTests } from "../lib/reviewDemand.ts";
import { resetInflight } from "../lib/inflight.ts";
import { initialMergeBoxUi, type MergeBoxUi } from "../lib/mergeBox.ts";
import { clearPendingUiWrites } from "../lib/uiState.ts";
import { initialLayout, setActiveLocation } from "../lib/panels.ts";
import {
  checkAnnotationsKey,
  checksKey,
  marksKey,
  marksPrefix,
  notesKey,
  dependencyChangesKey,
  mentionableKey,
  mergeBoxKey,
  rangeViewKey,
  reviewKey,
  sessionKey,
  statusKey,
} from "../queries.ts";
import { rangeViewQuery, registerRequestedRangeScope } from "../queries/range.ts";
import {
  GITHUB_CAPABILITIES,
  makeAuth,
  resetAccountRevisionForTests,
  seedAuth,
  seedConnectivity,
} from "./hosts.ts";
import { scoped } from "./scopes.ts";
import { artifactContentKey, artifactsKey, artifactsNewestKey } from "../queries/keys.ts";
import { useUi, type UiState } from "../store.ts";
import type { PrTab } from "../lib/prRef.ts";

export { GITHUB_CAPABILITIES, makeAuth } from "./hosts.ts";

/** A mark on `fixtureRef`'s All changes, whose edit may be in other places too. */
export const makeEditSource = (overrides: Partial<EditSource> = {}): EditSource => ({
  prKey: fixtureRef.locator,
  binding: captureWriteBinding(fixtureRef.locator),
  scope: "head",
  snapshotId: "snap-1",
  resolution: "head-identity",
  revs: { left: "base-sha", right: "head-sha" },
  mode: "shown",
  path: "src/file.ts",
  lines: null,
  epoch: 1,
  isMarked: true,
  ...overrides,
});

export const makeFile = (path: string, overrides: Partial<FileView> = {}): FileView => {
  const additions = overrides.additions ?? 0;
  const deletions = overrides.deletions ?? 0;
  const lineless =
    overrides.lineless ??
    (additions === 0 && deletions === 0 && !overrides.nothingToReview ? true : undefined);
  return {
    status: "modified",
    oldPath: path,
    path,
    blob: `blob-${path}`,
    reviewed: false,
    additions,
    deletions,
    generated: false,
    ...(lineless ? { lineless: true } : {}),
    ...overrides,
  };
};

/** An empty churn breakdown, for fixtures that don't care about the split. */
export const emptyChurn: ChurnPayload = {
  handwritten: { additions: 0, deletions: 0 },
  generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
  suffixes: [],
};

/** An empty CI check annotations payload. */
export const emptyAnnotations: CheckAnnotationsPayload = {
  scope: "head",
  view: "head-sha",
  head: "head-sha",
  items: [],
  runs: [],
  truncated: [],
  loading: false,
};

/** An empty dependency changes payload. */
export const emptyDependencyChanges: DependencyChangesPayload = {
  scope: "head",
  view: "head-sha",
  items: [],
  notes: [],
};

/** An empty CI-checks rollup — the PR has no checks at all. */
export const emptyChecksRollup: ChecksRollupPayload = { overall: "none", checks: [] };

export const makeCheckStatus = (
  overrides: Partial<CheckStatusPayload> = {},
): CheckStatusPayload => {
  const name = overrides.name ?? "test";
  const workflowName = overrides.workflowName ?? null;
  return {
    name,
    checkKey: overrides.checkKey ?? `${workflowName ?? ""}\u0000${name}`,
    workflowName,
    status: "COMPLETED",
    conclusion: "SUCCESS",
    url: null,
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
};

export const makeChecksRollup = (
  overrides: Partial<ChecksRollupPayload> = {},
): ChecksRollupPayload => ({ ...emptyChecksRollup, ...overrides });

export const makeReviewer = (
  overrides: Partial<ReviewerStatusPayload> = {},
): ReviewerStatusPayload => ({
  login: "reviewer1",
  state: "REQUESTED",
  reviewedCommitOid: null,
  stale: false,
  submittedAt: null,
  ...overrides,
});

/** An empty, all-`none` review state — no reviewers, no reviews, nothing
 * awaiting. `deriveReviewState`'s own output shape (`src/reviewState.ts`). */
export const emptyReviewState: ReviewStatePayload = {
  decision: "none",
  githubDecision: null,
  reviewRequired: false,
  approvedBy: [],
  changesRequestedBy: [],
  commentedBy: [],
  dismissed: [],
  awaiting: [],
  latest: null,
  reviewers: [],
};

export const makeReviewState = (
  overrides: Partial<ReviewStatePayload> = {},
): ReviewStatePayload => ({
  ...emptyReviewState,
  ...overrides,
});

/** A neither-merged-nor-closed lifecycle — the common open-PR case. */
export const emptyLifecycle: PrLifecyclePayload = { merged: null, closedAt: null };

export const makeLifecycle = (overrides: Partial<PrLifecyclePayload> = {}): PrLifecyclePayload => ({
  ...emptyLifecycle,
  ...overrides,
});

export const emptyChecksPayload: PrChecksPayload = {
  checks: emptyChecksRollup,
  review: emptyReviewState,
  lifecycle: emptyLifecycle,
  assignees: [],
  stateActions: [],
};

export const makeChecksPayload = (overrides: Partial<PrChecksPayload> = {}): PrChecksPayload => ({
  ...emptyChecksPayload,
  ...overrides,
});

/**
 * A fixture's resolution token (design 2026-09-29 §0): opaque on the wire,
 * here derived from the fields it stands for, so a fixture whose left or
 * baseline changes reads as a move.
 */
export const fixtureResolution = (view: {
  left: string;
  baseline: string;
  baselineReason?: string;
}): string => `${view.left}|${view.baseline}|${view.baselineReason ?? ""}`;

export const makeCommit = (overrides: Partial<CommitView> = {}): CommitView => {
  const oid = overrides.oid ?? "c1oid";
  const left = overrides.left ?? "parentoid";
  const baseline = overrides.baseline ?? "exact";
  const files = overrides.files ?? [makeFile("src/widget.ts")];
  return {
    oid,
    short: overrides.short ?? oid.slice(0, 7),
    author: "octocat",
    date: "2026-08-30",
    subject: "add widget core",
    body: "",
    files,
    reviewedCount: overrides.reviewedCount ?? 0,
    fileCount: overrides.fileCount ?? files.length,
    checks: null,
    left,
    baseline,
    resolution: fixtureResolution({ left, baseline, baselineReason: overrides.baselineReason }),
    churn: emptyChurn,
    mode: overrides.mode ?? "shown",
    ...overrides,
  };
};

export const makeRangeView = (overrides: Partial<RangeViewPayload> = {}): RangeViewPayload => {
  const left = overrides.left ?? "parentoid";
  const baseline = overrides.baseline ?? "exact";
  return {
    from: "c1oid",
    to: "c2oid",
    left,
    baseline,
    resolution: fixtureResolution({ left, baseline, baselineReason: overrides.baselineReason }),
    files: [makeFile("src/widget.ts")],
    churn: emptyChurn,
    stamp: { epoch: 1, revision: 1 },
    identity: "range-identity",
    complete: true,
    mode: overrides.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown"),
    ...overrides,
  };
};

/**
 * A test column declaring only `on` true: a positive control that does not depend on what any
 * provider's own column declares.
 */
export const capabilitiesWith = (...on: ProviderCapability[]): ProviderCapabilities => {
  const column: Record<ProviderCapability, boolean> = {
    ...capabilitiesWithout(...PROVIDER_CAPABILITY_NAMES),
  };
  for (const name of on) column[name] = true;
  return column;
};

/** GitHub's column with `off` declared false. */
export const capabilitiesWithout = (...off: ProviderCapability[]): ProviderCapabilities => ({
  ...GITHUB_CAPABILITIES,
  ...Object.fromEntries(off.map((name) => [name, false])),
});

export const makeSession = (overrides: Partial<SessionPayload> = {}): SessionPayload => {
  const commits = overrides.commits ?? [makeCommit()];
  return {
    ref: fixtureRef,
    repo: "octo/purr",
    base: "base-sha",
    head: "head-sha",
    pr: {
      number: 7,
      title: "Add widgets",
      body: "Adds **widgets**.",
      url: "https://github.com/octo/purr/pull/7",
      author: "octocat",
      baseRefName: "main",
      headRefName: "widgets",
      isDraft: false,
      state: "OPEN",
      additions: 12,
      deletions: 4,
      checks: emptyChecksRollup,
      review: emptyReviewState,
      lifecycle: emptyLifecycle,
      assignees: [],
    },
    commits,
    capabilities: GITHUB_CAPABILITIES,
    connection: "github",
    statusPolled: true,
    commitsLoading: overrides.commitsLoading ?? false,
    commitsTotal: overrides.commitsTotal ?? commits.length,
    headFiles: [makeFile("src/widget.ts"), makeFile("README.md", { reviewed: true })],
    summary: {
      total: 2,
      reviewed: 1,
      remaining: 1,
      size: { total: 20, reviewed: 10 },
      sizeExcludingGenerated: { total: 20, reviewed: 10 },
      changedSinceReview: [],
      unplacedReviews: 0,
      carryOver: null,
      mode: "shown",
      ...overrides.summary,
    },
    churn: {
      handwritten: { additions: 12, deletions: 4 },
      generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
      suffixes: [],
    },
    // No prior review of the viewer's by default — the "since my review" rail
    // entry is absent unless a test opts into it.
    lastReview: null,
    // Unresolved viewer by default (a session built offline) — the reviewer
    // pill's count wording; tests opt into a known viewer explicitly.
    viewerLogin: null,
    clone: { managed: false, history: "full" },
    sinceRevs: [],
    stamp: { epoch: 1, revision: 1 },
    identities: { head: "head-identity", commits: {} },
    complete: true,
    undoTop: null,
    mode: overrides.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown"),
    ...overrides,
  };
};

/** The viewer's last submitted review, defaulting to a usable since anchor. */
export const makeLastReview = (overrides: Partial<LastReviewPayload> = {}): LastReviewPayload => ({
  anchor: `anchor-${overrides.reviewedOid ?? "c1oid"}-${overrides.submittedAt ?? "2026-08-30T12:00:00Z"}`,
  reviewedOid: "c1oid",
  reviewedShort: "c1oid00",
  submittedAt: "2026-08-30T12:00:00Z",
  state: "COMMENTED",
  status: "changes",
  baseline: "exact" as const,
  baseChanged: false,
  ...overrides,
});

export const makeComment = (
  overrides: Partial<ReviewCommentPayload> = {},
): ReviewCommentPayload => ({
  id: "PRRC_1",
  databaseId: 1,
  author: "octocat",
  body: "a comment",
  createdAt: "2026-08-30T00:00:00Z",
  pending: false,
  viewerCanUpdate: false,
  viewerCanDelete: false,
  url: "https://github.com/octo/purr/pull/7#discussion_r1",
  reactions: [],
  ...overrides,
});

/**
 * Gives `commits` a linear history — each commit's first parent is the one
 * before it (the first's is `base`) — which placement needs spelled out to
 * trust the list order (`knownBlob`).
 */
export const linearCommits = <
  C extends { oid: string; left?: string; baseline?: string; resolution?: string },
>(
  base: string,
  commits: readonly C[],
): (C & { parents: string[]; left: string; resolution: string })[] =>
  commits.map((commit, i) => {
    const parent = commits[i - 1]?.oid ?? base;
    const left =
      commit.left && commit.left !== "parent" && commit.left !== "parentoid" ? commit.left : parent;
    return {
      ...commit,
      parents: [parent],
      left,
      resolution:
        commit.resolution ?? fixtureResolution({ left, baseline: commit.baseline ?? "exact" }),
    };
  });

/**
 * Seeds a fetched scope's view the way the app caches it: its own query
 * (design 2026-09-29 §1), never inside the session.
 */
export const seedRangeView = (
  client: QueryClient,
  ref: PrTab,
  scope: string,
  view: RangeViewPayload,
  snapshotId?: string,
): void => {
  registerRequestedRangeScope(ref, scope);
  const sess = client.getQueryData<SessionPayload>(sessionKey(ref));
  const sid = snapshotId ?? sess?.snapshotId ?? "unbound";
  const ws = view.mode ?? sess?.mode ?? "shown";
  const def = rangeViewQuery(ref, sid, scope, ws);
  client.setQueryData(def.queryKey, view);
  if (client !== queryClient) {
    queryClient.setQueryData(def.queryKey, view);
  }
};
/**
 * Seeds a session, moving any `ranges` a fixture spells inline into their own
 * view queries, so a fixture can still write `{ ...makeSession(), ranges }`.
 */
export const seedSession = (
  client: QueryClient,
  ref: PrTab,
  session: SessionPayload & { ranges?: Record<string, RangeViewPayload> },
): void => {
  if (!("ranges" in session)) {
    client.setQueryData(sessionKey(ref), session);
    if (client !== queryClient) {
      queryClient.setQueryData(sessionKey(ref), session);
    }
    return;
  }
  const { ranges, ...plain } = session;
  client.setQueryData(sessionKey(ref), plain);
  if (client !== queryClient) {
    queryClient.setQueryData(sessionKey(ref), plain);
  }
  for (const [scope, view] of Object.entries(ranges ?? {})) {
    seedRangeView(client, ref, scope, view, plain.snapshotId);
  }
};

export const makeThread = (overrides: Partial<ReviewThreadPayload> = {}): ReviewThreadPayload => ({
  id: "PRRT_1",
  path: "src/widget.ts",
  subjectType: "LINE",
  line: 3,
  startLine: null,
  originalLine: 3,
  originalStartLine: null,
  originalCommit: "c0ffee0000000000000000000000000000000000",
  commit: null,
  diffHunk: "",
  side: "RIGHT",
  startSide: null,
  isResolved: false,
  isOutdated: false,
  viewerCanResolve: true,
  viewerCanUnresolve: true,
  comments: [makeComment()],
  commentsTruncated: false,
  ...overrides,
});

/** A whole-file thread (`subjectType: "FILE"`, no line/startLine/side anchor). */
export const makeFileThread = (overrides: Partial<ReviewThreadPayload> = {}): ReviewThreadPayload =>
  makeThread({
    id: "PRRT_FILE_1",
    subjectType: "FILE",
    line: null,
    startLine: null,
    originalLine: null,
    ...overrides,
  });

export const makeConversationComment = (
  overrides: Partial<ConversationCommentPayload> = {},
): ConversationCommentPayload => ({
  id: "IC_1",
  databaseId: 10,
  author: "octocat",
  body: "a conversation comment",
  createdAt: "2026-08-30T00:00:00Z",
  viewerCanUpdate: false,
  viewerCanDelete: false,
  url: "https://github.com/octo/purr/pull/7#issuecomment-10",
  reactions: [],
  ...overrides,
});

export const emptyReview: ReviewPayload = {
  pending: null,
  threads: [],
  conversation: [],
  timeline: [],
};

export const makeReview = (overrides: Partial<ReviewPayload> = {}): ReviewPayload => ({
  ...emptyReview,
  ...overrides,
});

/** A submitted-review timeline event, for interleaving/rendering tests. */
export const makeTimelineReview = (
  overrides: Partial<TimelineEventPayload & { type: "review" }> = {},
): TimelineEventPayload => ({
  type: "review",
  id: "PRR_timeline_1",
  at: "2026-08-30T01:00:00Z",
  actor: "reviewer1",
  state: "APPROVED",
  body: "",
  url: "https://github.com/octo/purr/pull/7#pullrequestreview-1",
  commentCount: 0,
  ...overrides,
});

/** A grouped commit-push run, for the collapsed/expand rendering tests. */
export const makeTimelineCommitsPushed = (
  overrides: Partial<TimelineEventPayload & { type: "commits_pushed" }> = {},
): TimelineEventPayload => ({
  type: "commits_pushed",
  id: "commits:c1",
  at: "2026-08-30T02:00:00Z",
  commits: [
    {
      oid: "c1oid1234",
      short: "c1oid12",
      messageHeadline: "first commit",
      author: "octocat",
      committedDate: "2026-08-30T02:00:00Z",
    },
  ],
  ...overrides,
});

/** A force-push timeline event, for the before/after SHA rendering tests. */
export const makeTimelineForcePush = (
  overrides: Partial<TimelineEventPayload & { type: "force_pushed" }> = {},
): TimelineEventPayload => ({
  type: "force_pushed",
  id: "HRFP_timeline_1",
  at: "2026-08-30T03:00:00Z",
  actor: "octocat",
  beforeCommit: { oid: "beforeoid1234", short: "beforeo" },
  afterCommit: { oid: "afteroid1234", short: "afteroi" },
  ...overrides,
});

/** A merged-PR timeline event, for the #9 merge-commit-link rendering tests. */
export const makeTimelineMerged = (
  overrides: Partial<TimelineEventPayload & { type: "merged" }> = {},
): TimelineEventPayload => ({
  type: "merged",
  id: "ME_timeline_1",
  at: "2026-08-31T17:46:38Z",
  actor: "octocat",
  mergeRefName: "main",
  commit: { oid: "66fbcf378682285ca51c75a55563974792db53cf", short: "66fbcf3" },
  ...overrides,
});

export const makeNote = (overrides: Partial<NotePayload> = {}): NotePayload => ({
  id: "note-1",
  blobSha: "blob-src/widget.ts",
  line: 3,
  side: "RIGHT",
  name: "revisit",
  resolved: { scope: "head", path: "src/widget.ts" },
  ...overrides,
});

export const emptyNotes: NotesPayload = { notes: [] };

export const makeNotes = (notes: NotePayload[]): NotesPayload => ({ notes });

export const emptyMarks: MarksPayload = {
  base: "base",
  head: "head",
  coverage: {},
  stamp: { epoch: 1, revision: 1 },
  identity: "marks-identity",
  complete: true,
  mode: "shown",
};

export const makeMarks = (
  coverage: MarksPayload["coverage"] = {},
  overrides: Partial<MarksPayload> = {},
): MarksPayload => ({
  ...emptyMarks,
  coverage,
  ...overrides,
});

export const makeSearchResult = (overrides: Partial<SearchResult> = {}): SearchResult => ({
  path: "src/widget.ts",
  line: 3,
  side: "RIGHT",
  text: "const widget = 1;",
  matchStart: 6,
  matchEnd: 12,
  kind: "add",
  ...overrides,
});

export const makeSearchResponse = (
  results: SearchResult[],
  overrides: Partial<SearchResponse> = {},
): SearchResponse => ({
  results,
  total: results.length,
  revs: { left: "0".repeat(40), right: "1".repeat(40) },
  ...overrides,
});

export const unchangedStatus: PrStatusPayload = {
  changed: false,
  headMoved: false,
  baseMoved: false,
  updatedAt: "2026-08-30T00:00:00Z",
};

export const makeStatus = (overrides: Partial<PrStatusPayload> = {}): PrStatusPayload => ({
  ...unchangedStatus,
  ...overrides,
});

/**
 * A mergeable merge box on the fixture PR — the CLEAN, write-access, all-three-
 * methods-allowed baseline every merge test perturbs one field of. Matches what
 * `makeSession()` describes (base `main`, head `widgets`).
 */
export const makeMergeBox = (overrides: Partial<MergeBoxPayload> = {}): MergeBoxPayload => {
  const box: MergeBoxPayload = {
    headRefOid: "a".repeat(40),
    prState: "OPEN",
    isDraft: false,
    mergeStateStatus: "CLEAN",
    mergeableState: "MERGEABLE",
    gate: "clean",
    canMerge: true,
    blocked: null,
    checkCounts: { success: 0, failure: 0, pending: 0 },
    methods: ["MERGE", "SQUASH", "REBASE"],
    defaultMethod: "SQUASH",
    defaults: {
      MERGE: { headline: "Merge pull request #7 from octo/widgets", body: "Adds **widgets**." },
      SQUASH: { headline: "Add widgets (#7)", body: "Co-authored-by: someone <s@s>" },
    },
    writeAccess: true,
    viewerCanMergeAsAdmin: false,
    updateBranchOffered: false,
    stackRebase: null,
    baseRefName: "main",
    effectiveTarget: "main",
    headRefName: "widgets",
    branchDeletion: {
      automatic: false,
      offered: true,
      headRefDeleted: false,
      fork: false,
      defaultBranch: false,
    },
    autoMerge: null,
    autoMergeAllowed: true,
    queueTarget: false,
    mergeDisabled: false,
    stack: null,
    startActions: [],
    cancelActions: [],
    inQueue: null,
    ...overrides,
  };
  return {
    ...box,
    // The server's resolution (§3.1), unless a test names its own.
    effectiveTarget: overrides.effectiveTarget ?? box.stack?.baseRefName ?? box.baseRefName,
    startActions: overrides.startActions ?? fixtureStartActions(box),
    cancelActions: overrides.cancelActions ?? fixtureCancelActions(box),
  };
};

/**
 * The offers a fixture box carries unless a test names its own: a direct
 * merge wherever the gate allows one, and Disable auto-merge while it is on.
 * Tests that exercise bypass or auto-merge pass `startActions` explicitly —
 * which offers exist is the server's decision (`src/mergeBox.ts`), and this
 * is only the baseline the existing box tests were written against.
 */
const fixtureStartActions = (box: MergeBoxPayload): MergeBoxPayload["startActions"] =>
  !box.mergeDisabled &&
  box.writeAccess &&
  box.prState === "OPEN" &&
  !box.isDraft &&
  !box.queueTarget &&
  box.canMerge
    ? [{ action: "merge", pin: "pin-merge" }]
    : [];

const fixtureCancelActions = (box: MergeBoxPayload): MergeBoxPayload["cancelActions"] =>
  !box.mergeDisabled && box.writeAccess && box.autoMerge !== null ? ["disable_auto_merge"] : [];

/** A merge operation as the server reports it (async-merge spec §5); `merged`/`ours` by default. */
export const makeMergeOperation = (over: Partial<MergeOperationView> = {}): MergeOperationView => ({
  opId: "op-1",
  locator: "L1",
  number: 7,
  revision: "rev-1",
  clientToken: "tok-1",
  state: "merged",
  origin: "ours",
  startedAt: "2026-09-02T00:00:00Z",
  requested: { action: "merge", method: "SQUASH", bypass: false },
  target: "main",
  result: { mergeCommitOid: "f".repeat(40) },
  layers: null,
  acked: false,
  ...over,
});

/** `GET .../merge`'s payload around a box: no operations, no box error. */
export const mergeRead = (box: MergeBoxPayload): MergeReadPayload => ({
  box,
  boxError: null,
  operations: [],
});

/** The box's UI state with nothing touched, online, idle, head not moved. */
export const restingMergeUi = (overrides: Partial<MergeBoxUi> = {}): MergeBoxUi => ({
  ...initialMergeBoxUi(),
  busy: false,
  online: true,
  headMoved: false,
  refetching: false,
  ...overrides,
});

/** The session facts the view-model needs alongside the payload. */
export const mergePrContext = { locator: "L1", repoPath: "octo/purr", number: 7, commitCount: 1 };

/**
 * The ref matching `makeSession()`'s repo and PR number. Its locator is an arbitrary token: the
 * client never reads anything out of a locator, so tests never spell a real one.
 */
export const fixtureRef: PrRefPayload = scoped({
  locator: "L1",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
  needsAccount: true,
  subjectsKey: "github",
  webLinks: true,
});

/** A ref for tests: locator `L<number>` unless given, in `octo/purr` unless given. */
export const testRef = (
  number: number,
  { repoPath = "octo/purr", locator = `L${number}` }: { repoPath?: string; locator?: string } = {},
): PrRefPayload =>
  scoped({
    locator,
    repoPath,
    repoName: repoPath.slice(repoPath.indexOf("/") + 1),
    repoOwner: repoPath.slice(0, repoPath.indexOf("/")),
    number,
    needsAccount: true,
    subjectsKey: "github",
    webLinks: true,
  });

const initialUi = (): Partial<UiState> => ({
  pr: fixtureRef,
  tabs: [fixtureRef],
  lastReviewRef: fixtureRef,
  activeCommit: null,
  commitTabs: [],
  commitBlobPanelId: null,
  commitActiveSurface: "diff",
  // Tests render into an already-decided route; only a real boot with a restored
  // active tab starts unsettled (see `routeSettled` in store.ts).
  routeSettled: true,
  // As for a page a link gave its PR; one that starts on none opens what purr was started on.
  launchTarget: "done",
  stash: {},
  scope: "head",
  path: null,
  dir: null,
  panels: initialLayout(),
  locations: {},
  view: "unified",
  filter: EMPTY_FILE_FILTER,
  hideReviewed: false,
  focusLine: null,
  // Cleared per test, or a recorded fetched-scope failure would leak into the
  // next test's rail rendering.
  context: 3,
  // Session-only, and shallow-merged like everything here: a jump's widening left
  // behind would silently change the next test's rendered context.
  contextOverride: null,
  composer: null,
  fileComposerPath: null,
  replyTo: null,
  drafts: {},
  draftMeta: {},
  unfinishedNotes: {},
  lineSelection: null,
  noteForm: null,
  flashLine: null,
  drawerOpen: false,
  // Closed by default here, so a suite that renders the whole app doesn't have
  // to reason about the pane unless it is what the suite is about. The SHIPPED
  // default (open) is exercised by App.part*.test.tsx's own block and by
  // bootRestore.test.tsx.
  inspector: { open: false, tab: "convo" },
  conversationOpen: false,
  inboxOpen: false,
  inboxCursor: null,
  inboxReplyTo: null,
  inboxFilter: "unresolved",
  // Shallow-merged like the rest: one test's collapsed threads must not carry over.
  commentsMode: "open",
  collapsedThreads: {},
  blamePanelOpen: false,
  blameTarget: null,
  activeModal: null,
  selectorInitialQuery: "",
  selectorCommandMode: false,
  helpInitialTab: null,
  modalOpener: null,
  modalOpenerFallback: null,
  notesPanelOpen: false,
  searches: {},
  asks: {},
  searchFocusNonce: 0,
  find: {},
  occurrence: null,
  sessionsMenuOpen: false,
  identityMenuOpenFor: null,
  sinceNotice: null,
  sameEdits: { newest: null, offer: null },
  walks: {},
  walkAsks: {},
  walkKnown: [],
  guideBarHeight: 0,
  searchMode: "diff",
  searchCtx: 3,
  searchToggles: { matchCase: false, wholeWord: false, regex: false },
  toast: null,
  lightboxImage: null,
  booted: true,
  showCiAnnotations: true,
  artifactPreviewByDefault: false,
  showDependencyInsights: true,
  markdownDiffMode: "rendered",
  svgDiffMode: "rendered",
  mermaidDiffMode: "rendered",
  imageDiffMode: "2-up",
  imageZoom: "fit",
  showKeybar: true,
  showDiscoveryHints: true,
  dismissedHints: [],
  guideSeen: false,
  seenReleaseIds: null,
  tourSteps: {},
  tourOfferDismissed: false,
  tourFollowed: [],
  hideWhitespace: false,
  wrap: true,
  sidebarOpen: true,
  treeView: false,
  groupByDirectory: true,
  fileSort: "path",
  fileSortDirection: "asc",
  collapsedDirs: new Set(),
  // Both of these are shallow-merged like everything else here, so omitting them
  // let one test's state leak into the next: a settings modal left open, or a
  // large diff another test had expanded still counting as loaded.
  loadedLargeDiffs: new Set(),
  openedFolds: {},
  symbolView: {},
  // Review navigation's per-tab history and cursor, and its transient requests.
  visits: EMPTY_VISITS,
  navCursor: null,
  revealRequest: null,
  restorePin: null,
  restoreIntent: null,
  editingPaths: new Map(),
  lastSeen: {},
  // Tier 0 for every tab by default: a test that is about the strip's titles
  // (or the card's T1/T2/T3 tiers) seeds `identities` explicitly, exactly like
  // it seeds a session.
  identities: {},
  tabActing: {},
  tabRouteVia: {},
  tabGroups: [],
  dismissedBranches: [],
  dismissedTitles: [],
  collapsedStackKeys: [],
  autoGroupByBranch: true,
  rabbitHole: null,
  moveComparisonOpen: null,
  rabbitHoleHistory: [],
  rabbitHolePlacement: "dock",
  rabbitHoleDockHeight: 280,
  searchDockHeight: 360,
  rabbitHolePeekWidth: 820,
  rabbitHolePeekHeight: 440,
  rabbitHoleDirection: "down",
  rabbitHoleFilter: "all",
});

export const resetUi = (overrides: Partial<UiState> = {}): void => {
  // The in-flight registry is module state like the store itself: a mutation
  // left hanging by one test would keep its key "in flight" (and so every
  // button bound to it disabled) for every test after it. The action layer's own
  // latches (review-cache write counters, in-flight range fetches, the
  // stale-viewed toast epochs) leak exactly the same way, so they reset here too.
  resetInflight();
  resetActionLatches();
  resetReviewOwners();
  resetReviewDemandForTests();
  resetReviewQueue();
  clearSeededReviews();
  const state: Partial<UiState> = {
    ...initialUi(),
    ...(overrides.pr === null ? { launchTarget: "wanted" } : {}),
    ...overrides,
  };
  // A test that overrides `fileSort` without also overriding `fileSortDirection` gets
  // that mode's own default direction, so it behaves like a real mode switch rather than
  // silently inheriting whatever direction an earlier test left on the shared store.
  if (overrides.fileSort !== undefined && overrides.fileSortDirection === undefined) {
    state.fileSortDirection = defaultSortDirection(overrides.fileSort);
  }
  if (overrides.fileSort !== undefined && overrides.groupByDirectory === undefined) {
    state.groupByDirectory = overrides.fileSort !== "size";
  }
  // `path`/`dir` mirror the active panel's location; keep the invariant for
  // tests that set them directly without building a panel layout.
  if ((state.path !== undefined || state.dir !== undefined) && overrides.panels === undefined) {
    state.panels = setActiveLocation(
      state.panels ?? initialLayout(),
      state.path ?? null,
      state.dir ?? null,
    );
  }
  if (overrides.inboxOpen && overrides.inspector === undefined) {
    state.inspector = { open: true, tab: "inbox" };
  } else if (overrides.notesPanelOpen && overrides.inspector === undefined) {
    state.inspector = { open: true, tab: "notes" };
  } else if (overrides.conversationOpen !== undefined && overrides.inspector === undefined) {
    state.inspector = { open: overrides.conversationOpen, tab: "convo" };
  } else if (overrides.inspector !== undefined) {
    state.conversationOpen = overrides.inspector.open;
    state.inboxOpen = overrides.inspector.open && overrides.inspector.tab === "inbox";
    state.notesPanelOpen = overrides.inspector.open && overrides.inspector.tab === "notes";
  }
  // The tab list follows an overridden route: the active PR is always a tab.
  if (overrides.pr !== undefined && overrides.tabs === undefined) {
    state.tabs = overrides.pr ? [overrides.pr] : [];
  }
  if (overrides.pr !== undefined && overrides.lastReviewRef === undefined) {
    state.lastReviewRef = overrides.pr;
  }
  useUi.setState(state);
  // AFTER the write, never before: `setState` fires the store's persistence
  // subscription (store.ts), and `state` always carries a fresh `tabs` array —
  // so resetting the UI queues a durable patch as a side effect. Cancelling it
  // here is what stops every test from starting with a live pending flush.
  //
  // Pending writes only, NOT the cache: setup.ts seeds the cache for every test
  // (the Conversation pane closed), and wiping it here would silently undo that.
  clearPendingUiWrites();
};

/** Renders `ui` inside a query-client provider seeded with fake server data. */
export const emptyMentionable: MentionablePayload = { users: [] };

/** GitHub reachable, empty outbox — the connectivity default every render seeds. */
export const onlineConnectivity: ConnectivityPayload = {
  online: true,
  since: "2026-08-30T00:00:00Z",
  outboxCount: 0,
  lastSync: null,
};

export const makeConnectivity = (
  overrides: Partial<ConnectivityPayload> = {},
): ConnectivityPayload => ({ ...onlineConnectivity, ...overrides });

// oxlint-disable-next-line purr/no-adhoc-state -- test fixture: seeded review registry across renderWithData and test fetch routers
const seededReviews = new Map<string, ReviewPayload>();

export const setSeededReview = (pr: PrLocated, review: ReviewPayload): void => {
  seededReviews.set(pr.locator, review);
};

export const getSeededReview = (pr: PrLocated): ReviewPayload | undefined => {
  return seededReviews.get(pr.locator);
};

export const clearSeededReviews = (): void => {
  seededReviews.clear();
};

/** The review route's PR (`/api/pr/<locator>/review`), matched against the parsed pathname. */
const reviewRouteOf = (input: RequestInfo | URL): PrLocated | null => {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const route = parsePrApiPath(new URL(raw, "http://test.invalid").pathname);
  return route?.tail === "review" ? { locator: route.locator } : null;
};

export const isReviewUrl = (input: RequestInfo | URL): boolean => reviewRouteOf(input) !== null;

export const parsePrFromReviewUrl = (input: RequestInfo | URL): PrLocated | null =>
  reviewRouteOf(input);

export const makeReviewResponse = (review: ReviewPayload = emptyReview): Response => {
  return new Response(JSON.stringify(review), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

export const mutatingMethods = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export const isMutatingRequest = (input: unknown, init?: unknown): boolean => {
  const method = (
    typeof init === "object" && init !== null && "method" in init && typeof init.method === "string"
      ? init.method
      : input instanceof Request
        ? input.method
        : "GET"
  ).toUpperCase();
  return mutatingMethods.has(method);
};

export const getMutatingCalls = (fetchSpy: { mock: { calls: unknown[][] } }): unknown[][] => {
  return fetchSpy.mock.calls.filter(([input, init]) => isMutatingRequest(input, init));
};

export const expectNoMutations = (fetchSpy: { mock: { calls: unknown[][] } }): void => {
  const mutating = getMutatingCalls(fetchSpy);
  expect(mutating).toEqual([]);
};

/**
 * Exactly `expectedCount` writes happened, all with `method`: reads (such as a
 * reader's mount refetch) are allowed, a write of any other method is not.
 */
export const expectMutationCount = (
  fetchSpy: { mock: { calls: unknown[][] } },
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  expectedCount: number,
): void => {
  const methods = getMutatingCalls(fetchSpy).map(([input, init]) =>
    (typeof init === "object" &&
    init !== null &&
    "method" in init &&
    typeof init.method === "string"
      ? init.method
      : input instanceof Request
        ? input.method
        : "GET"
    ).toUpperCase(),
  );
  expect(methods).toEqual(Array.from({ length: expectedCount }, () => method));
};

export const stubReviewFetch = (
  resolveReview: () => ReviewPayload = () =>
    queryClient.getQueryData(reviewKey(fixtureRef)) ?? getSeededReview(fixtureRef) ?? emptyReview,
): ReturnType<typeof vi.fn> => {
  const fetchSpy = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const isGet = method === "GET";
    const payload = isGet ? resolveReview() : emptyReview;
    return Promise.resolve(makeReviewResponse(payload));
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

/**
 * A client for `renderWithData` signed in on `webOrigin` (an Enterprise origin, say), or with
 * no auth answer at all when it is `undefined`: the web origin is not known yet.
 */
export const clientOnOrigin = (webOrigin: string | undefined): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  if (webOrigin === undefined) resetAccountRevisionForTests();
  else seedAuth(makeAuth({ webOrigin }));
  return client;
};

/** A fingerprint as the server mints it: 22 URL-safe characters. */
export const ARTIFACT_FINGERPRINT_FIXTURE = "AAAAAAAAAAAAAAAAAAAAAA";

export const makeArtifactVersion = (
  overrides: Partial<ArtifactVersionRef> = {},
): ArtifactVersionRef => ({
  fingerprint: ARTIFACT_FINGERPRINT_FIXTURE,
  title: "Report",
  revision: null,
  relation: "this-commit",
  commitsBehind: 0,
  // As the server answers with the whole commit list loaded: a session commit's version is selectable.
  selectable:
    (overrides.revision ?? null) !== null &&
    (overrides.relation ?? "this-commit") !== "newer-upstream" &&
    overrides.relation !== "unknown-commit",
  createdBy: { login: "octocat", isBot: false },
  updatedBy: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: null,
  size: 12,
  ...overrides,
});

export const makeArtifact = (overrides: Partial<ArtifactSummary> = {}): ArtifactSummary => ({
  key: "art1",
  number: 1,
  format: "markdown",
  selected: null,
  selectedKnown: true,
  newest: makeArtifactVersion(),
  webUrl: null,
  ...overrides,
});

export const makeArtifactsPayload = (
  artifacts: readonly ArtifactSummary[],
  overrides: Partial<ArtifactsPayload> = {},
): ArtifactsPayload => ({
  commit: "head-sha",
  displayedHead: "head-sha",
  artifacts,
  truncated: false,
  ...overrides,
});

export const renderWithData = (
  ui: ReactElement,
  {
    session = makeSession(),
    review = emptyReview,
    notes,
    marks = emptyMarks,
    status = unchangedStatus,
    checks,
    mentionable,
    mergeBox,
    connectivity = onlineConnectivity,
    annotations = emptyAnnotations,
    artifacts,
    client: suppliedClient,
  }: {
    session?: SessionPayload;
    review?: ReviewPayload;
    notes?: NotesPayload;
    marks?: MarksPayload;
    status?: PrStatusPayload;
    /** Omit to let the header fall back to `session.pr.checks`/`.review`
     * (the un-polled case); pass to simulate the poller's own, possibly
     * fresher, `GET checks` response. */
    checks?: PrChecksPayload;
    /** Seeds the base (unfiltered) @-mention candidate pool. */
    mentionable?: MentionablePayload;
    /**
     * Seeds `GET .../merge`. Omit and the merge box renders nothing at all — its
     * query is `enabled` only on an open PR with the pane open, and it never
     * invents a payload, so an un-seeded test's box is simply absent rather than
     * half-rendered.
     */
    mergeBox?: MergeBoxPayload;
    /** Overrides the online-by-default connectivity — for offline-state tests. */
    connectivity?: ConnectivityPayload;
    /** Seeds CI check annotations for the head. */
    annotations?: CheckAnnotationsPayload;
    /** Seeds the PR's artifact lists (newest, by scope) and the versions' content. */
    artifacts?: {
      newest?: ArtifactsPayload;
      byScope?: Record<string, ArtifactsPayload>;
      content?: ArtifactContentPayload[];
      /** The binding incarnation `content` was read under (null: none, an unscoped test's). */
      incarnation?: string | null;
    };
    /**
     * The client to seed and render against. Supply one when the test needs to
     * change cached data AFTER the first render — the merge box's §3.4 case, where
     * a refetch has to come back describing a different head while the editor is
     * open, and there is no other way to reach the client this function creates.
     */
    client?: QueryClient;
  } = {},
): RenderResult => {
  const client =
    suppliedClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
  // Signed in, as the app always is once a PR shows: avatars load from this
  // account's host. A test that supplies its own client seeds (or omits) auth itself. Online by
  // default, so no component fires a real `GET /api/hosts`.
  if (suppliedClient === undefined) seedAuth(makeAuth(), connectivity);
  else seedConnectivity(connectivity);
  const targetPr = useUi.getState().pr;
  if (targetPr) seedSession(client, targetPr, session);
  seedSession(client, fixtureRef, session);
  const since = sinceScopeOf(session);
  if (since) markPrefetchedRangeScope(fixtureRef, since);
  setSeededReview(fixtureRef, review);
  if (targetPr) setSeededReview(targetPr, review);
  client.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  if (targetPr) {
    client.setQueryData(reviewKey(targetPr), review);
    queryClient.setQueryData(reviewKey(targetPr), review);
  }
  client.setQueryData(statusKey(fixtureRef), status);
  if (checks) client.setQueryData(checksKey(fixtureRef), checks);
  if (notes) client.setQueryData(notesKey(fixtureRef, session?.snapshotId ?? "unbound"), notes);
  client.setQueryData(
    marksKey(fixtureRef, session?.snapshotId ?? "unbound", "head", session?.mode ?? "shown"),
    marks,
  );
  client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, marks);
  if (mentionable) client.setQueryData(mentionableKey(fixtureRef, ""), mentionable);
  if (mergeBox) client.setQueryData(mergeBoxKey(fixtureRef), mergeRead(mergeBox));
  const sid = session?.snapshotId ?? "unbound";
  if (annotations) {
    client.setQueryData(checkAnnotationsKey(fixtureRef, sid, "head"), {
      ...annotations,
      view: annotations.view === "head-sha" && session ? session.head : annotations.view,
      head: annotations.head === "head-sha" && session ? session.head : annotations.head,
    });
  }
  client.setQueryData(
    dependencyChangesKey(fixtureRef, sid, "head", session?.base, session?.head),
    emptyDependencyChanges,
  );
  if (artifacts?.newest) client.setQueryData(artifactsNewestKey(fixtureRef), artifacts.newest);
  for (const [scope, list] of Object.entries(artifacts?.byScope ?? {})) {
    client.setQueryData(artifactsKey(fixtureRef, scope), list);
  }
  for (const content of artifacts?.content ?? []) {
    client.setQueryData(
      artifactContentKey(
        fixtureRef,
        content.key,
        content.fingerprint,
        artifacts?.incarnation ?? null,
      ),
      content,
    );
  }
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>
      <PrRevisionProvider>
        <OpenTabRevisionsProvider>
          <WalkProvider>
            <LucideProvider strokeWidth={1.5} absoluteStrokeWidth>
              {children}
            </LucideProvider>
          </WalkProvider>
        </OpenTabRevisionsProvider>
      </PrRevisionProvider>
    </QueryClientProvider>
  );
  return render(ui, { wrapper });
};

/** A minimal MediaQueryList stand-in — jsdom does not implement matchMedia.
 * Used by theme.test.ts (the "system" pref resolves against it) and
 * ThemePicker.test.tsx (which only needs it stubbed, not fired). */
export class FakeMediaQueryList {
  matches: boolean;
  private readonly listeners: Array<(event: { matches: boolean }) => void> = [];

  constructor(matches: boolean) {
    this.matches = matches;
  }

  addEventListener(_type: string, listener: (event: { matches: boolean }) => void): void {
    this.listeners.push(listener);
  }

  removeEventListener(): void {
    // unused by theme.ts, present to satisfy the MediaQueryList shape
  }

  fire(matches: boolean): void {
    this.matches = matches;
    for (const listener of this.listeners) listener({ matches });
  }
}

/** Stubs the global `matchMedia` with a `FakeMediaQueryList` fixed at
 * `prefersDark`, and returns it so a test can later `fire()` an OS-level
 * change. Callers that don't need that just discard the return value. */
export const stubMatchMedia = (prefersDark: boolean): FakeMediaQueryList => {
  const media = new FakeMediaQueryList(prefersDark);
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => media),
  );
  return media;
};

/**
 * Stubs the global `ResizeObserver` — jsdom does not implement it — and returns
 * a handle that FIRES it, so a test can drive a real width change through
 * whatever the component does with one.
 *
 * Without this, code keyed off an observed width is untestable in the worst
 * way: it silently reads a constant. `PrBrowser`'s label fit is keyed off the
 * dashboard's observed width, and dropping that width from the key passed the
 * whole suite before this existed, because the width never changed.
 */
/** The observed subset of a `ResizeObserverEntry`, built rather than asserted:
 * `PrBrowser` reads `entries[0].contentRect.width` and nothing else. */
export const resizeEntryFor = (target: Element, width: number): ResizeObserverEntry => {
  const box = { inlineSize: width, blockSize: 0 };
  return {
    target,
    contentRect: {
      width,
      height: 0,
      x: 0,
      y: 0,
      top: 0,
      right: width,
      bottom: 0,
      left: 0,
      toJSON: () => ({}),
    },
    borderBoxSize: [box],
    contentBoxSize: [box],
    devicePixelContentBoxSize: [box],
  };
};

export const stubResizeObserver = (): { resize: (width: number) => void } => {
  const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] };
        observers.push(this.entry);
      }
      observe(target: Element): void {
        this.entry.targets.push(target);
      }
      unobserve(): void {
        // never needed: these observers live as long as the test
      }
      disconnect(): void {
        this.entry.targets.length = 0;
      }
    },
  );
  return {
    resize: (width: number): void => {
      for (const observer of observers) {
        const entries = observer.targets.map((target) => resizeEntryFor(target, width));
        if (entries.length > 0) observer.callback(entries, new ResizeObserver(() => {}));
      }
    },
  };
};

/**
 * Runs `fn` (typically a `render`/`renderWithData` call) with `scrollWidth`
 * stubbed wider than `clientWidth` on every element, so `useIsTruncated`'s
 * `scrollWidth > clientWidth` check reads true — jsdom does no real layout,
 * so both are always 0 otherwise, and the check runs inside a ref callback
 * at MOUNT time, before a test can get a handle on the specific node to
 * stub it directly. Stubbing the `HTMLElement` prototype (restored after
 * `fn` returns) is the only way to be in place before that mount.
 */
/** Restores a stubbed prototype property to its exact prior state — INCLUDING
 * "didn't have an OWN descriptor at all", which a plain `if (descriptor)
 * defineProperty(...)` guard leaves stubbed forever: `scrollWidth`/
 * `clientWidth` are inherited from `Element.prototype`, not owned by
 * `HTMLElement.prototype` itself, so `getOwnPropertyDescriptor` on the
 * latter starts out `undefined` — the "restore" branch never firing, and
 * the stub silently leaking into every test that runs after this one. */
const restoreOwnProperty = (
  target: object,
  key: string,
  original: PropertyDescriptor | undefined,
): void => {
  if (original) Object.defineProperty(target, key, original);
  else Reflect.deleteProperty(target, key);
};

export const withTruncatedElements = <T,>(fn: () => T): T => {
  const scrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
  const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, value: 200 });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 100 });
  try {
    return fn();
  } finally {
    restoreOwnProperty(HTMLElement.prototype, "scrollWidth", scrollWidth);
    restoreOwnProperty(HTMLElement.prototype, "clientWidth", clientWidth);
  }
};

/**
 * The revs a diff of `scope` answers with (`DiffResponse.revs`), for tests
 * that place against a scope without fetching a diff; null while a since
 * scope's left side is unresolved.
 */
export const scopeDiffRevs = (
  session: Parameters<typeof scopeRevs>[0],
  scope: string,
): DiffResponse["revs"] | null => {
  const { base, head } = scopeRevs(session, scope);
  return base === null ? null : { left: base, right: head };
};

/**
 * `diff` at the revs the server answers `scope` with, read from the session
 * (and the scope's view, for a range or since scope) already seeded in
 * `client`: what a diff query caches for that scope. Unchanged when neither
 * is seeded yet.
 */
// oxlint-disable-next-line no-unnecessary-type-parameters -- fixtures pass untyped literals; the result is the same shape
export const diffAt = <D,>(client: QueryClient, scope: string, diff: D): D => {
  const session = client.getQueryData<SessionPayload>(sessionKey(fixtureRef));
  if (!session) return diff;
  const sid = session.snapshotId ?? "unbound";
  const ws = useUi.getState().hideWhitespace ? "hidden" : (session.mode ?? "shown");
  const view = client.getQueryData<RangeViewPayload>(rangeViewKey(fixtureRef, sid, scope, ws));
  const revs = scopeDiffRevs({ ...session, ranges: view ? { [scope]: view } : {} }, scope);
  return revs ? { ...diff, revs } : diff;
};

/**
 * PR scoping as the app installs it, with `fixtureRef`'s acting answer (in the shared
 * `queryClient`, which a test then renders against) naming binding incarnation `incarnation`.
 * `usePrIncarnation(fixtureRef)` then yields it, so content seeded with `artifacts.incarnation`
 * sits under the key the reader computes, not under "none". Returns the uninstall.
 */
export const scopeFixturePrTo = (incarnation: string): (() => void) => {
  const uninstall = installPrScope();
  const acting: ActingAnswer = {
    identityKey: "u-octocat",
    login: "octocat",
    revision: "rev-octocat",
    notice: null,
    choices: [],
    scopes: {
      repo: { key: fixtureRef.repoPath, label: fixtureRef.repoPath },
      owner: { key: fixtureRef.repoOwner, label: fixtureRef.repoOwner },
    },
    previousRevision: null,
    incarnation,
  };
  queryClient.setQueryData(actingKey(fixtureRef), acting);
  return uninstall;
};
