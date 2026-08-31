// The shared review model. Both the web UI and the TUI drive this; neither owns
// any state logic of its own.

import * as git from "./git.ts";
import * as github from "./github.ts";
import type { PullRequest } from "./github.ts";
import * as store from "./state.ts";
import type { ReviewState } from "./state.ts";
import type {
  CommitView,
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
}

/** Options for producing a diff scoped to the session. */
export interface DiffForOptions {
  commit?: string;
  path?: string;
  context?: number;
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

export const openSession = (target?: string): Session => {
  const pr = github.pullRequest(target);
  const repo = github.currentRepo();
  const { head, base } = git.fetchPullRequest(pr);
  const state = store.load(repo, pr.number);
  return { repo, pr, head, base, state };
};

export const persist = (session: Session): void =>
  store.save(session.repo, session.pr.number, session.state);

/** Per-commit file lists, each file carrying its blob at that commit. */
export const commitViews = ({ pr, state }: Session): CommitView[] =>
  pr.commits.map((commit) => {
    const meta = git.commitMeta(commit.oid);
    const changed = git.filesInCommit(commit.oid);
    const blobs = git.blobsAt(
      commit.oid,
      changed.map((file) => file.path),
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
export const headView = ({ base, head, state }: Session): FileView[] => {
  const changed = git.filesInRange(base, head);
  const blobs = git.blobsAt(
    head,
    changed.map((file) => file.path),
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

export const diffFor = (session: Session, { commit, path, context }: DiffForOptions) =>
  git.parseDiff(git.rawDiff({ base: session.base, head: session.head, commit, path, context }));

export const toggleFile = (
  session: Session,
  { path, commit }: ToggleFileOptions,
): FileReviewResult => {
  const rev = commit ?? session.head;
  const blob = git.blobAt(rev, path);
  const reviewed = store.toggle(session.state, path, blob);
  persist(session);
  return { path, blob, reviewed };
};

export const setFileReviewed = (
  session: Session,
  { path, commit, reviewed }: SetFileReviewedOptions,
): FileReviewResult => {
  const rev = commit ?? session.head;
  const blob = git.blobAt(rev, path);
  if (reviewed) store.approve(session.state, path, blob);
  else store.unapprove(session.state, path, blob);
  persist(session);
  return { path, blob, reviewed };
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
