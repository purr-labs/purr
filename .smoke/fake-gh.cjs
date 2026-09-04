#!/usr/bin/env node
/*
 * A PATH-shimmed fake `gh` for the merge box's BROWSER pass — the only way a
 * real browser drives a merge without a real PR existing anywhere.
 *
 * THE RULE: this script ABSORBS `mergePullRequest` and answers with a merged
 * payload. It never spawns a real `gh`, and there is no real `gh` on the PATH the
 * server runs with, so a browser click cannot reach GitHub even in principle.
 * `PURR_NO_MERGE` is deliberately NOT set here — the point of the pass is to
 * exercise the merge path end to end; the isolation comes from this file being
 * the only `gh` that exists.
 *
 * Answers by CONTENT (which query text arrived), not by call order: purr fires
 * several `gh` calls concurrently for one `/review` read.
 */
const fs = require("node:fs");
const path = require("node:path");

const dir = process.env.PURR_SMOKE_DIR;
const state = path.join(dir, "state.json");
const readState = () => JSON.parse(fs.readFileSync(state, "utf8"));
const writeState = (next) => fs.writeFileSync(state, JSON.stringify(next));

const args = process.argv.slice(2);
const inputAt = args.indexOf("--input");
const stdin = inputAt >= 0 && args[inputAt + 1] === "-" ? fs.readFileSync(0, "utf8") : "";
const queryArg = args.find((a) => typeof a === "string" && a.startsWith("query="));
let query = queryArg ? queryArg.slice("query=".length) : "";
if (!query && stdin) {
  try {
    query = JSON.parse(stdin).query ?? "";
  } catch {
    /* not a {query, variables} body */
  }
}
const body = `${query}\n${stdin}`;
/**
 * `--slurp` (gh's paginated form) answers with an ARRAY of pages, not one object —
 * purr's `prTimeline`/`reviewThreads` readers `flatMap` over it. Answering the
 * single-page shape there surfaces as "pages.flatMap is not a function".
 */
const slurped = args.includes("--slurp");
const out = (value) => {
  process.stdout.write(JSON.stringify(slurped ? [value] : value));
  process.exit(0);
};

const HEAD = readState().headOid;
const MERGE_OID = "1234567890abcdef1234567890abcdef12345678";

/* ------------------------------------------------------- gh repo view --json */

// `currentRepoOrNull`'s own call. Answering the wrong shape here surfaced as a
// bare "Cannot read properties of undefined (reading 'split')" at boot.
if (args[0] === "repo" && args[1] === "view") {
  out({ nameWithOwner: "octo/smoke" });
}

/* ---------------------------------------------------------- gh pr view --json */

if (args[0] === "pr" && args[1] === "view") {
  const fields = args[args.indexOf("--json") + 1] ?? "";
  const merged = readState().merged;
  const lifecycle = merged
    ? {
        state: "MERGED",
        mergedAt: "2026-09-02T12:00:00Z",
        mergedBy: { login: "octocat" },
        mergeCommit: { oid: MERGE_OID },
        closedAt: "2026-09-02T12:00:00Z",
      }
    : { state: "OPEN", mergedAt: null, mergedBy: null, mergeCommit: null, closedAt: null };
  // The narrower status-poll field list, distinguished by a field only it asks
  // for (`mergeStateStatus` rides both now, so `updatedAt` + no `title` is the
  // tell — the status list has no `title`).
  if (!fields.includes("title")) {
    return out({
      headRefOid: HEAD,
      updatedAt:
        readState().updatedAt ?? (merged ? "2026-09-02T12:00:00Z" : "2026-09-01T00:00:00Z"),
      statusCheckRollup: readState().rollup,
      reviewRequests: [],
      latestReviews: [{ author: { login: "reviewer1" }, state: "APPROVED", commit: { oid: HEAD } }],
      state: lifecycle.state,
      isDraft: readState().isDraft,
      assignees: [],
      reviewDecision: readState().reviewDecision,
      baseRefName: "main",
      mergedAt: lifecycle.mergedAt,
      mergedBy: lifecycle.mergedBy,
      mergeCommit: lifecycle.mergeCommit,
      closedAt: lifecycle.closedAt,
      mergeStateStatus: readState().mergeStateStatus,
      mergeable: readState().mergeable,
    });
  }
  return out({
    id: "PR_smoke",
    number: 42,
    title: "Teach the widget to purr",
    body: "Adds a **purring** mode to the widget, plus a regression test.",
    url: "https://github.com/octo/smoke/pull/42",
    author: { login: "octocat" },
    baseRefName: "main",
    headRefName: "widget-purr",
    headRefOid: HEAD,
    isDraft: readState().isDraft,
    state: lifecycle.state,
    additions: 12,
    deletions: 2,
    changedFiles: 1,
    commits: [
      {
        oid: HEAD,
        messageHeadline: "Teach the widget to purr",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "octocat" }],
      },
    ],
    files: [{ path: "widget.txt", additions: 12, deletions: 2 }],
    reviewDecision: readState().reviewDecision,
    statusCheckRollup: readState().rollup,
    reviewRequests: [],
    latestReviews: [{ author: { login: "reviewer1" }, state: "APPROVED", commit: { oid: HEAD } }],
    assignees: [],
    updatedAt: merged ? "2026-09-02T12:00:00Z" : "2026-09-01T00:00:00Z",
    mergedAt: lifecycle.mergedAt,
    mergedBy: lifecycle.mergedBy,
    mergeCommit: lifecycle.mergeCommit,
    closedAt: lifecycle.closedAt,
  });
}

/* -------------------------------------------------------------- the mutation */

if (body.includes("mergePullRequest")) {
  // ABSORBED. Recorded so the pass can assert the request purr actually made,
  // and the PR flips to MERGED for every subsequent read.
  const current = readState();
  fs.appendFileSync(path.join(dir, "merges.jsonl"), `${stdin}\n`);
  writeState({ ...current, merged: true });
  return out({
    data: {
      mergePullRequest: {
        pullRequest: {
          id: "PR_smoke",
          state: "MERGED",
          mergedAt: "2026-09-02T12:00:00Z",
          mergeCommit: { oid: MERGE_OID },
        },
      },
    },
  });
}

if (body.includes("deleteRef")) {
  fs.appendFileSync(path.join(dir, "merges.jsonl"), `${stdin}\n`);
  const current = readState();
  writeState({ ...current, headRefDeleted: true });
  return out({ data: { deleteRef: { clientMutationId: null } } });
}

/* ------------------------------------------------------------ the merge box */

if (body.includes("viewerMergeHeadlineText")) {
  const current = readState();
  return out({
    data: {
      repository: {
        id: "R_smoke",
        viewerPermission: "ADMIN",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
        deleteBranchOnMerge: false,
        autoMergeAllowed: true,
        defaultBranchRef: { name: "main" },
        mergeQueue: null,
        pullRequest: {
          id: "PR_smoke",
          number: 42,
          state: current.merged ? "MERGED" : "OPEN",
          isDraft: current.isDraft,
          headRefOid: HEAD,
          baseRefName: "main",
          mergeStateStatus: current.mergeStateStatus,
          mergeable: current.mergeable,
          headRef: current.headRefDeleted ? null : { id: "REF_widget", name: "widget-purr" },
          headRepository: { id: "R_smoke" },
          baseRepository: { id: "R_smoke" },
          autoMergeRequest: null,
          mergeQueueEntry: null,
          viewerCanUpdateBranch: false,
          viewerCanMergeAsAdmin: true,
          reviewDecision: current.reviewDecision,
          baseRef: {
            branchProtectionRule: {
              requiredApprovingReviewCount: 2,
              requiresStatusChecks: true,
            },
          },
          mergeHeadline: "Merge pull request #42 from octo/widget-purr",
          mergeBody: "Adds a **purring** mode to the widget, plus a regression test.",
          squashHeadline: "Teach the widget to purr (#42)",
          squashBody: "Co-authored-by: reviewer1 <reviewer1@example.com>",
        },
      },
    },
  });
}

/* ----------------------------------------------------- the review payload */

if (body.includes("reviewThreads(first:50")) {
  return out({
    data: { repository: { pullRequest: { reviewThreads: { pageInfo: {}, nodes: [] } } } },
  });
}

if (body.includes("timelineItems")) {
  const current = readState();
  const nodes = [
    {
      __typename: "PullRequestReview",
      id: "PRR_1",
      state: "APPROVED",
      body: "Looks good — the purr is convincing.",
      url: "https://github.com/octo/smoke/pull/42#pullrequestreview-1",
      submittedAt: "2026-09-01T10:00:00Z",
      author: { login: "reviewer1" },
      comments: { totalCount: 0 },
    },
  ];
  if (current.merged) {
    nodes.push({
      __typename: "MergedEvent",
      id: "ME_1",
      createdAt: "2026-09-02T12:00:00Z",
      actor: { login: "octocat" },
      mergeRefName: "main",
      commit: { oid: MERGE_OID, abbreviatedOid: MERGE_OID.slice(0, 7) },
    });
  }
  return out({
    data: { repository: { pullRequest: { timelineItems: { pageInfo: {}, nodes } } } },
  });
}

if (body.includes("issueComments") || body.includes("comments(first:")) {
  return out({ data: { repository: { pullRequest: { comments: { pageInfo: {}, nodes: [] } } } } });
}

if (body.includes("reviews(states:[PENDING])") || body.includes("states:[PENDING]")) {
  return out({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } });
}

if (body.includes("viewer{login")) {
  return out({ data: { viewer: { login: "octocat" } } });
}

/* ------------------------------------------------------------------ default */

// Anything unrecognized answers an EMPTY-but-valid shape rather than failing:
// the pass is about the merge box, and an unrelated read failing would only add
// noise to a screenshot. Nothing that mutates can reach here — the two mutation
// bodies are matched above, and `gh api --method POST/PATCH/DELETE` is not
// something purr's merge path issues.
if (args[0] === "api" && args.includes("--method")) {
  process.stderr.write(`fake gh: refusing an unmodelled REST write: ${args.join(" ")}`);
  process.exit(1);
}
out({ data: {} });
