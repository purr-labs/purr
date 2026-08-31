// The shared review model. Both the web UI and the TUI drive this; neither owns
// any state logic of its own.

import * as git from './git.mjs';
import * as github from './github.mjs';
import * as store from './state.mjs';

export const openSession = (target) => {
  const pr = github.pullRequest(target);
  const repo = github.currentRepo();
  const { head, base } = git.fetchPullRequest(pr);
  const state = store.load(repo, pr.number);
  return { repo, pr, head, base, state };
};

export const persist = (session) => store.save(session.repo, session.pr.number, session.state);

/** Per-commit file lists, each file carrying its blob at that commit. */
export const commitViews = ({ pr, state }) =>
  pr.commits.map((commit) => {
    const meta = git.commitMeta(commit.oid);
    const changed = git.filesInCommit(commit.oid);
    const blobs = git.blobsAt(
      commit.oid,
      changed.map((file) => file.path),
    );
    const files = changed.map((file) => ({
      ...file,
      blob: blobs[file.path],
      reviewed: store.isApproved(state, file.path, blobs[file.path]),
    }));
    return {
      ...meta,
      files,
      reviewedCount: files.filter((file) => file.reviewed).length,
    };
  });

/** The cumulative diff's files, reviewed against the blob each has at head. */
export const headView = ({ base, head, state }) => {
  const changed = git.filesInRange(base, head);
  const blobs = git.blobsAt(
    head,
    changed.map((file) => file.path),
  );
  return changed.map((file) => ({
    ...file,
    blob: blobs[file.path],
    reviewed: store.isApproved(state, file.path, blobs[file.path]),
  }));
};

export const summary = (session) => {
  const files = headView(session);
  const reviewed = files.filter((file) => file.reviewed).length;
  return { total: files.length, reviewed, remaining: files.length - reviewed };
};

export const diffFor = (session, { commit, path, context }) =>
  git.parseDiff(
    git.rawDiff({ base: session.base, head: session.head, commit, path, context }),
  );

export const toggleFile = (session, { path, commit }) => {
  const rev = commit ?? session.head;
  const blob = git.blobAt(rev, path);
  const reviewed = store.toggle(session.state, path, blob);
  persist(session);
  return { path, blob, reviewed };
};

export const setFileReviewed = (session, { path, commit, reviewed }) => {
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
export const syncViewed = (session) => {
  const files = headView(session);
  const remote = github.viewedStates(session.repo, session.pr.number);
  const changes = files.filter(
    (file) => (remote[file.path] === 'VIEWED') !== file.reviewed,
  );
  for (const file of changes) github.setViewed(session.pr.id, file.path, file.reviewed);
  return { pushed: changes.length, total: files.length };
};

export const submit = (session, { event, body }) => {
  const drafts = session.state.drafts;
  const response = github.submitReview(session.repo, session.pr.number, {
    event,
    body: body ?? session.state.reviewBody,
    commitId: session.head,
    comments: drafts,
  });
  session.state.drafts = [];
  session.state.reviewBody = '';
  persist(session);
  return response;
};
