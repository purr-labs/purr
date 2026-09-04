// The shared review model. Both the web UI and the TUI drive this; neither owns
// any state logic of its own.

import * as git from "./git.ts";
import * as github from "./github.ts";
import type { PullRequest } from "./github.ts";
import * as store from "./state.ts";
import type { ReviewState } from "./state.ts";
import type {
  CommitView,
  DiffResponse,
  FileReviewResult,
  FileView,
  ReviewSummary,
  SyncViewedResult,
} from "@purr/api-types";

/** An open review, bundling the PR, its diff range, and persisted progress. */
export interface Session {
  repo: string;
  pr: PullRequest;
  head: string;
  base: string;
  state: ReviewState;
  /** The local clone (possibly bare) every git command for this session runs in. */
  dir: string;
}

/** Options for producing a diff scoped to the session. */
export interface DiffForOptions {
  commit?: string;
  path?: string;
  context?: number;
  /** Hides whitespace-only changes (`git diff -w`); cached separately from the default. */
  ignoreWhitespace?: boolean;
}

/** Options for flipping a file's reviewed state. */
export interface ToggleFileOptions {
  path: string;
  commit?: string;
}

/** Options for explicitly setting a file's reviewed state. */
export interface SetFileReviewedOptions {
  path: string;
  commit?: string;
  reviewed: boolean;
}

/** Options for submitting the session's drafts as a GitHub review. */
export interface SubmitOptions {
  event: string;
  body?: string;
}

const buildSession = (repo: string, pr: github.PullRequest, dir: string): Session => {
  const { head, base } = git.fetchPullRequest(pr, dir);
  const state = store.load(repo, pr.number);
  const session: Session = { repo, pr, head, base, state, dir };
  // Record the clone path so a later `purr` from anywhere can reuse it.
  if (state.repoPath !== dir) {
    state.repoPath = dir;
    persist(session);
  }
  return session;
};

/** Opens a PR resolved from the cwd's repo (the classic `purr [pr]` path). */
export const openSession = (target?: string): Session => {
  const pr = github.pullRequest(target);
  const repo = github.currentRepo();
  // Record the clone's toplevel, not a possibly-transient subdirectory.
  const dir = git.gitOrNull("rev-parse", "--show-toplevel")?.trim() || process.cwd();
  return buildSession(repo, pr, dir);
};

/** Options for opening a PR against an explicit repo and clone directory. */
export interface OpenSessionForOptions {
  repo: string;
  number: number;
  dir: string;
}

/** Opens a PR by explicit `owner/repo` + number against a known clone. */
export const openSessionFor = ({ repo, number, dir }: OpenSessionForOptions): Session =>
  buildSession(repo, github.pullRequestFor(repo, number), dir);

export const persist = (session: Session): void =>
  store.save(session.repo, session.pr.number, session.state);

/** Per-commit file lists, each file carrying its blob at that commit. */
export const commitViews = ({ pr, state, dir }: Session): CommitView[] =>
  pr.commits.map((commit) => {
    const meta = git.commitMeta(commit.oid, dir);
    const changed = git.filesInCommit(commit.oid, dir);
    const blobs = git.blobsAt(
      commit.oid,
      changed.map((file) => file.path),
      dir,
    );
    const files: FileView[] = changed.map((file) => {
      const blob = blobs[file.path] ?? store.ABSENT_BLOB;
      return { ...file, blob, reviewed: store.isApproved(state, file.path, blob) };
    });
    return {
      ...meta,
      files,
      reviewedCount: files.filter((file) => file.reviewed).length,
    };
  });

/** The cumulative diff's files, reviewed against the blob each has at head. */
export const headView = ({ base, head, state, dir }: Session): FileView[] => {
  const changed = git.filesInRange(base, head, dir);
  const blobs = git.blobsAt(
    head,
    changed.map((file) => file.path),
    dir,
  );
  return changed.map((file) => {
    const blob = blobs[file.path] ?? store.ABSENT_BLOB;
    return { ...file, blob, reviewed: store.isApproved(state, file.path, blob) };
  });
};

export const summary = (session: Session): ReviewSummary => {
  const files = headView(session);
  const reviewed = files.filter((file) => file.reviewed).length;
  return { total: files.length, reviewed, remaining: files.length - reviewed };
};

/**
 * The file's diff, honoring the whitespace toggle. When hiding whitespace
 * empties out an otherwise-changed file, `whitespaceOnly` is set so the
 * caller can show "only whitespace changes" instead of a bare empty diff —
 * distinct from a file with genuinely no textual diff (e.g. binary).
 * Detecting that only costs a second `git diff` in that one rare case.
 */
export const diffFor = (
  session: Session,
  { commit, path, context, ignoreWhitespace }: DiffForOptions,
): DiffResponse => {
  const files = git.parseDiff(
    git.rawDiff({
      base: session.base,
      head: session.head,
      commit,
      path,
      context,
      dir: session.dir,
      ignoreWhitespace,
    }),
  );
  const whitespaceOnly =
    ignoreWhitespace === true &&
    files.length === 0 &&
    path !== undefined &&
    git.parseDiff(
      git.rawDiff({
        base: session.base,
        head: session.head,
        commit,
        path,
        context,
        dir: session.dir,
      }),
    ).length > 0;
  return { files, whitespaceOnly };
};

/**
 * Whether `path`'s blob at PR head ("all changes") is currently marked
 * reviewed. The head blob itself never moves within a session — only the
 * approved-blobs set does — so callers compute this before and after a
 * mutation off one `git.blobAt` call.
 */
const isHeadReviewed = (session: Session, path: string, headBlob: string): boolean =>
  store.isApproved(session.state, path, headBlob);

export const toggleFile = (
  session: Session,
  { path, commit }: ToggleFileOptions,
): FileReviewResult => {
  const headBlob = git.blobAt(session.head, path, session.dir);
  const wasHeadReviewed = isHeadReviewed(session, path, headBlob);
  const rev = commit ?? session.head;
  const blob = git.blobAt(rev, path, session.dir);
  const reviewed = store.toggle(session.state, path, blob);
  persist(session);
  const headChanged = isHeadReviewed(session, path, headBlob) !== wasHeadReviewed;
  return { path, blob, reviewed, headChanged };
};

/**
 * Sets one file's reviewed state at `commit` (or head), scoped by blob as
 * everywhere else. `headChanged` reports whether the PR-head ("all changes")
 * reviewed status flipped as a side effect — marking reviewed in a commit
 * scope only sometimes flips it, since the file may be touched again later —
 * and is the signal the server uses to push GitHub's native Viewed checkbox.
 */
export const setFileReviewed = (
  session: Session,
  { path, commit, reviewed }: SetFileReviewedOptions,
): FileReviewResult => {
  const headBlob = git.blobAt(session.head, path, session.dir);
  const wasHeadReviewed = isHeadReviewed(session, path, headBlob);
  const rev = commit ?? session.head;
  const blob = git.blobAt(rev, path, session.dir);
  if (reviewed) store.approve(session.state, path, blob);
  else store.unapprove(session.state, path, blob);
  persist(session);
  const headChanged = isHeadReviewed(session, path, headBlob) !== wasHeadReviewed;
  return { path, blob, reviewed, headChanged };
};

/**
 * Pushes the head-blob verdict onto GitHub's native Viewed checkboxes. Only
 * files whose remote state disagrees are touched, so a re-sync is nearly free.
 */
export const syncViewed = (session: Session): SyncViewedResult => {
  const files = headView(session);
  const remote = github.viewedStates(session.repo, session.pr.number);
  const changes = files.filter((file) => (remote[file.path] === "VIEWED") !== file.reviewed);
  for (const file of changes) github.setViewed(session.pr.id, file.path, file.reviewed);
  return { pushed: changes.length, total: files.length };
};

export const submit = (session: Session, { event, body }: SubmitOptions): unknown => {
  const drafts = session.state.drafts;
  const response = github.submitReview(session.repo, session.pr.number, {
    event,
    body: body ?? session.state.reviewBody,
    commitId: session.head,
    comments: drafts,
  });
  session.state.drafts = [];
  session.state.reviewBody = "";
  persist(session);
  return response;
};
