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
const state = dir ? path.join(dir, "state.json") : "";
const readState = () =>
  state && fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, "utf8")) : {};
const writeState = (next) => {
  if (state) fs.writeFileSync(state, JSON.stringify(next));
};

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
if (dir) {
  fs.appendFileSync(
    path.join(dir, "gh.log"),
    `[${new Date().toISOString()}] ARGS: ${JSON.stringify(args)} BODY: ${body.slice(0, 300)}\n`,
  );
}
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
  const st = readState();
  const merged = Boolean(st.merged);
  const title = st.title ?? "Teach the widget to purr";
  const assignees = st.assignees ?? [];
  const reviewRequests = st.reviewRequests ?? [];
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
      updatedAt: st.updatedAt ?? (merged ? "2026-09-02T12:00:00Z" : "2026-09-01T00:00:00Z"),
      statusCheckRollup: st.rollup,
      reviewRequests,
      latestReviews: [{ author: { login: "reviewer1" }, state: "APPROVED", commit: { oid: HEAD } }],
      state: lifecycle.state,
      isDraft: st.isDraft,
      assignees,
      reviewDecision: st.reviewDecision,
      baseRefName: "main",
      mergedAt: lifecycle.mergedAt,
      mergedBy: lifecycle.mergedBy,
      mergeCommit: lifecycle.mergeCommit,
      closedAt: lifecycle.closedAt,
      mergeStateStatus: st.mergeStateStatus,
      mergeable: st.mergeable,
    });
  }
  return out({
    id: "PR_smoke",
    number: 42,
    title,
    body: "Adds a **purring** mode to the widget, plus a regression test.",
    url: "https://github.com/octo/smoke/pull/42",
    author: { login: "octocat" },
    baseRefName: "main",
    headRefName: "widget-purr",
    headRefOid: HEAD,
    isDraft: st.isDraft,
    state: lifecycle.state,
    additions: st.additions ?? 12,
    deletions: st.deletions ?? 2,
    changedFiles: st.changedFiles ?? 1,
    commits: st.commits
      ? JSON.parse(
          JSON.stringify(st.commits)
            .replaceAll('"HEAD"', `"${HEAD}"`)
            .replaceAll('"C1"', `"${st.c1Oid ?? ""}"`),
        )
      : st.c1Oid
        ? [
            {
              oid: st.c1Oid,
              messageHeadline: "Teach the widget to purr",
              messageBody: "",
              authoredDate: "2026-09-01T00:00:00Z",
              committedDate: "2026-09-01T00:00:00Z",
              authors: [{ login: "octocat" }],
            },
            {
              oid: HEAD,
              messageHeadline: title,
              messageBody: "",
              authoredDate: "2026-09-01T01:00:00Z",
              committedDate: "2026-09-01T01:00:00Z",
              authors: [{ login: "octocat" }],
            },
          ]
        : [
            {
              oid: HEAD,
              messageHeadline: title,
              messageBody: "",
              authoredDate: "2026-09-01T00:00:00Z",
              committedDate: "2026-09-01T00:00:00Z",
              authors: [{ login: "octocat" }],
            },
          ],
    files: st.files ?? [{ path: "widget.txt", additions: 12, deletions: 2 }],
    reviewDecision: st.reviewDecision,
    statusCheckRollup: st.rollup,
    reviewRequests,
    latestReviews: [{ author: { login: "reviewer1" }, state: "APPROVED", commit: { oid: HEAD } }],
    assignees,
    updatedAt: merged ? "2026-09-02T12:00:00Z" : "2026-09-01T00:00:00Z",
    mergedAt: lifecycle.mergedAt,
    mergedBy: lifecycle.mergedBy,
    mergeCommit: lifecycle.mergeCommit,
    closedAt: lifecycle.closedAt,
  });
}

/* -------------------------------------------------------------- the mutation */

if (body.includes("updatePullRequestReview(")) {
  return out({
    data: {
      updatePullRequestReview: {
        pullRequestReview: { id: "PRR_pending" },
      },
    },
  });
}

if (body.includes("submitPullRequestReview")) {
  const delay = readState().submitReviewDelayMs ?? 0;
  if (delay > 0) {
    setTimeout(() => {
      out({
        data: {
          submitPullRequestReview: {
            pullRequestReview: {
              state: "COMMENTED",
              url: "https://github.com/octo/smoke/pull/42#pullrequestreview-42",
            },
          },
        },
      });
    }, delay);
    return;
  }
  return out({
    data: {
      submitPullRequestReview: {
        pullRequestReview: {
          state: "COMMENTED",
          url: "https://github.com/octo/smoke/pull/42#pullrequestreview-42",
        },
      },
    },
  });
}

if (body.includes("deletePullRequestReview")) {
  return out({
    data: {
      deletePullRequestReview: {
        pullRequestReview: { id: "PRR_pending" },
      },
    },
  });
}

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

/* ----------------------------------------------------------- comment post */

if (
  body.includes("addPullRequestReview(") ||
  body.includes("addPullRequestReviewThread(") ||
  body.includes("addPullRequestReviewComment(") ||
  body.includes("addComment(")
) {
  const st = readState();
  if (st.commentPostDelayMs) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, st.commentPostDelayMs);
  }
  if (st.failCommentPost) {
    process.stderr.write("GraphQL: Simulated comment post failure\n");
    process.exit(1);
  }
  if (body.includes("addPullRequestReviewThread(")) {
    return out({
      data: {
        addPullRequestReviewThread: {
          thread: { id: "PRRT_smoke" },
        },
      },
    });
  }
  return out({
    data: {
      addPullRequestReview: {
        pullRequestReview: { id: "PRR_smoke", body: "" },
      },
    },
  });
}

if (
  args[0] === "api" &&
  args.includes("--method") &&
  args.some((a) => typeof a === "string" && a.includes("/reviews"))
) {
  const st = readState();
  if (st.commentPostDelayMs) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, st.commentPostDelayMs);
  }
  if (st.failCommentPost) {
    process.stderr.write("REST: Simulated comment post failure\n");
    process.exit(1);
  }
  return out({ id: 12345, body: "" });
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
          autoMergeRequest: current.autoMergeRequest ?? null,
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
  // A scenario can seed review threads (wire shape) in its state.json.
  const rawNodes = readState().reviewThreads ?? [];
  const nodes = JSON.parse(
    JSON.stringify(rawNodes)
      .replaceAll('"HEAD"', `"${HEAD}"`)
      .replaceAll('"C1"', `"${readState().c1Oid ?? ""}"`),
  ).map((node) => ({
    // GitHub always sends these (null for a single-line thread); a seeded
    // thread that leaves them out would otherwise reach purr as undefined.
    startLine: null,
    originalLine: node.line ?? null,
    originalStartLine: null,
    ...node,
  }));
  return out({
    data: { repository: { pullRequest: { reviewThreads: { pageInfo: {}, nodes } } } },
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
  const nodes = readState().conversationComments ?? [];
  return out({ data: { repository: { pullRequest: { comments: { pageInfo: {}, nodes } } } } });
}

if (body.includes("reviews(states:[PENDING])") || body.includes("states:[PENDING]")) {
  const pendingReview = readState().pendingReview;
  const nodes = pendingReview ? [pendingReview] : [];
  return out({ data: { repository: { pullRequest: { reviews: { nodes } } } } });
}

if (body.includes("viewer{login")) {
  const pendingReview = readState().pendingReview;
  const nodes = pendingReview ? [pendingReview] : [];
  return out({
    data: {
      viewer: { login: "octocat" },
      repository: {
        pullRequest: {
          reviews: { nodes },
        },
      },
    },
  });
}

/* ----------------------------------------------------- mentionable users */

const FIXED_MENTIONABLE_USERS = [
  {
    login: "mona",
    name: "Mona Lisa",
    avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
  },
  {
    login: "hubot",
    name: "Hubot",
    avatarUrl: "https://avatars.githubusercontent.com/u/2?v=4",
  },
  {
    login: "octocat",
    name: "The Octocat",
    avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4",
  },
  {
    login: "heidi",
    name: "Heidi",
    avatarUrl: "https://avatars.githubusercontent.com/u/4?v=4",
  },
];

if (body.includes("mentionableUsers")) {
  return out({
    data: {
      repository: {
        mentionableUsers: {
          nodes: FIXED_MENTIONABLE_USERS,
        },
      },
    },
  });
}

/* -------------------------------------------------------- user profile */

const PROFILES = {
  octocat: {
    login: "octocat",
    name: "The Octocat",
    bio: "Mona's loyal companion",
    company: "@github",
    location: "San Francisco, CA",
    avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4",
  },
  reviewer1: {
    login: "reviewer1",
    name: "Reviewer One",
    bio: "Code reviewer extraordinaire",
    company: "@purr",
    location: "Internet",
    avatarUrl: "https://avatars.githubusercontent.com/u/10001?v=4",
  },
  mona: {
    login: "mona",
    name: "Mona Lisa",
    bio: "GitHub mascot",
    company: "@github",
    location: "San Francisco, CA",
    avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
  },
  hubot: {
    login: "hubot",
    name: "Hubot",
    bio: "A robot that does things",
    company: "@github",
    location: "Everywhere",
    avatarUrl: "https://avatars.githubusercontent.com/u/2?v=4",
  },
  heidi: {
    login: "heidi",
    name: "Heidi",
    bio: "Security & automation",
    company: "@github",
    location: "Zurich",
    avatarUrl: "https://avatars.githubusercontent.com/u/4?v=4",
  },
};

if (
  body.includes("user(login:") ||
  body.includes("user(login =") ||
  body.includes("user(login:$login)")
) {
  let targetLogin = "";
  const loginArg = args.find((a) => typeof a === "string" && a.startsWith("login="));
  if (loginArg) {
    targetLogin = loginArg.slice("login=".length);
  } else if (stdin) {
    try {
      targetLogin = JSON.parse(stdin).variables?.login ?? "";
    } catch {}
  }
  if (!targetLogin) {
    const m = body.match(/user\s*\(\s*login\s*:\s*["']?([a-zA-Z0-9_-]+)["']?\s*\)/);
    if (m && m[1] && m[1] !== "$login") {
      targetLogin = m[1];
    }
  }
  const user = targetLogin ? (PROFILES[targetLogin.toLowerCase()] ?? null) : null;
  return out({ data: { user } });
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
