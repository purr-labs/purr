import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

import type { IssueComment, ReviewComment, Side } from "@purr/api-types";

const MAX_BUFFER = 64 * 1024 * 1024;

const execFileAsync = promisify(execFile);

export interface GhUser {
  login: string;
  name?: string;
  id?: string;
  is_bot?: boolean;
}

export interface PullRequestCommit {
  oid: string;
  messageHeadline?: string;
  messageBody?: string;
  authoredDate?: string;
  committedDate?: string;
  authors?: GhUser[];
}

export interface PullRequestFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface StatusCheckRollupItem {
  __typename?: string;
  name?: string;
  context?: string;
  state?: string;
  conclusion?: string;
  status?: string;
  [key: string]: unknown;
}

export interface PullRequest {
  id: string;
  number: number;
  title: string;
  body: string;
  url: string;
  author: GhUser;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  state: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: PullRequestCommit[];
  files: PullRequestFile[];
  reviewDecision: string | null;
  statusCheckRollup: StatusCheckRollupItem[];
}

export interface PullRequestListItem {
  number: number;
  title: string;
  author: GhUser;
  updatedAt: string;
  isDraft: boolean;
  headRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
}

export type ViewedStatesMap = Record<string, string>;

export interface ReviewDraftComment {
  path: string;
  body: string;
  line: number;
  side?: string;
  startLine?: number;
}

export interface SubmitReviewInput {
  event: string;
  body?: string;
  comments: ReviewDraftComment[];
  commitId: string;
}

interface RestComment {
  id: number;
  path: string;
  line?: number;
  original_line?: number;
  side?: Side;
  body: string;
  user?: { login?: string };
  created_at: string;
  in_reply_to_id?: number;
  html_url: string;
}

interface RestIssueComment {
  id: number;
  body: string;
  user?: { login?: string };
  created_at: string;
}

interface ViewedStatesPage {
  data: {
    repository: {
      pullRequest: {
        files: {
          nodes: { path: string; viewerViewedState: string }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
    };
  };
}

const gh = (...args: string[]): string =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: MAX_BUFFER });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- single trust boundary for `gh` CLI JSON output; T is a parse-time assertion of trusted input, callers rely on it only in return position
const ghJson = <T>(...args: string[]): T => JSON.parse(gh(...args)) as T;

/** `ghJson`, but async — for request paths that must not block the event loop. */
const ghJsonAsync = async <T>(...args: string[]): Promise<T> => {
  const { stdout } = await execFileAsync("gh", args, { maxBuffer: MAX_BUFFER });
  // oxlint-disable-next-line no-unsafe-type-assertion -- same trust boundary as `ghJson`
  return JSON.parse(stdout) as T;
};

export const currentRepo = (): string =>
  ghJson<{ nameWithOwner: string }>("repo", "view", "--json", "nameWithOwner").nameWithOwner;

/**
 * Like `currentRepo`, but null outside a repo (or when gh cannot resolve one).
 * This is gh's own base-repo resolution, which prefers `upstream` over
 * `origin` — in a fork clone, bare PR numbers must scope to the base repo.
 */
export const currentRepoOrNull = (): string | null => {
  try {
    return currentRepo();
  } catch {
    return null;
  }
};

/** Async `currentRepoOrNull`, for the server's request paths. */
export const currentRepoOrNullAsync = async (): Promise<string | null> => {
  try {
    const { nameWithOwner } = await ghJsonAsync<{ nameWithOwner: string }>(
      "repo",
      "view",
      "--json",
      "nameWithOwner",
    );
    return nameWithOwner;
  } catch {
    return null;
  }
};

const PR_FIELDS = [
  "id",
  "number",
  "title",
  "body",
  "url",
  "author",
  "baseRefName",
  "headRefName",
  "headRefOid",
  "isDraft",
  "state",
  "additions",
  "deletions",
  "changedFiles",
  "commits",
  "files",
  "reviewDecision",
  "statusCheckRollup",
].join(",");

export const pullRequest = (target?: string): PullRequest =>
  target
    ? ghJson<PullRequest>("pr", "view", target, "--json", PR_FIELDS)
    : ghJson<PullRequest>("pr", "view", "--json", PR_FIELDS);

/** A PR by explicit repo and number — works from any cwd, unlike `pullRequest`. */
export const pullRequestFor = (repo: string, number: number): PullRequest =>
  ghJson<PullRequest>("pr", "view", String(number), "--repo", repo, "--json", PR_FIELDS);

/**
 * Bare-clones `owner/repo` via gh (so its auth applies) into `dir`.
 * Async on purpose: a clone can take minutes, and the server must keep
 * answering other requests while it runs.
 */
export const cloneBare = async (repo: string, dir: string): Promise<void> => {
  await execFileAsync("gh", ["repo", "clone", repo, dir, "--", "--bare"], {
    maxBuffer: MAX_BUFFER,
  });
};

/** One `gh search prs` hit. No head branch — the search API doesn't expose it. */
export interface SearchedPr {
  number: number;
  title: string;
  repository: { nameWithOwner: string };
  author?: GhUser;
  updatedAt: string;
  isDraft?: boolean;
}

const SEARCH_PR_FIELDS = "number,title,repository,author,updatedAt,isDraft";

const searchPrsCall = async (extra: string[]): Promise<SearchedPr[]> => {
  const { stdout } = await execFileAsync(
    "gh",
    ["search", "prs", "--state", "open", "--limit", "20", "--json", SEARCH_PR_FIELDS, ...extra],
    { maxBuffer: MAX_BUFFER },
  );
  // oxlint-disable-next-line no-unsafe-type-assertion -- same trust boundary as `ghJson`: gh's own --json output
  return JSON.parse(stdout) as SearchedPr[];
};

/** Partial results with the failure surfaced — never all-or-nothing. */
export interface PrSearchResponse {
  hits: SearchedPr[];
  /** Set when any of the underlying gh calls failed; `hits` may be partial. */
  error?: string;
}

/** gh failures carry the useful text on stderr; fall back to the Error message. */
const failureMessage = (reason: unknown): string => {
  if (
    typeof reason === "object" &&
    reason !== null &&
    "stderr" in reason &&
    typeof reason.stderr === "string" &&
    reason.stderr.trim()
  ) {
    return reason.stderr.trim();
  }
  return reason instanceof Error ? reason.message : String(reason);
};

/**
 * Open PRs matching `query` across every repo gh can see: the user's own PRs
 * (`--involves @me` — no text filter, so the client can fuzzy-match titles
 * and numbers gh's text search would miss) plus gh's free-text search for
 * the query. The query is split into whitespace tokens so gh ANDs the terms
 * (one argv element would be a quoted phrase). Either call may fail (offline,
 * rate limit, a query gh rejects) without sinking the other: whatever
 * succeeded is returned, and any failure is surfaced in `error`. Async so a
 * slow search API never blocks the server.
 */
export const searchPullRequests = async (query: string): Promise<PrSearchResponse> => {
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  const calls = [searchPrsCall(["--involves", "@me"])];
  // `--` stops flag parsing, so no token can become a gh flag.
  if (tokens.length) calls.push(searchPrsCall(["--", ...tokens]));
  const settled = await Promise.allSettled(calls);
  const hits = settled
    .filter((result) => result.status === "fulfilled")
    .flatMap((result) => result.value);
  const errors = settled
    .filter((result) => result.status === "rejected")
    .map((result) => failureMessage(result.reason));
  return errors.length ? { hits, error: errors.join("; ") } : { hits };
};

const PR_LIST_FIELDS =
  "number,title,author,updatedAt,isDraft,headRefName,additions,deletions,changedFiles";

export const listPullRequests = (limit = 30): PullRequestListItem[] =>
  ghJson<PullRequestListItem[]>("pr", "list", "--limit", String(limit), "--json", PR_LIST_FIELDS);

/** Async `listPullRequests`, for the server's request paths. */
export const listPullRequestsAsync = (limit = 30): Promise<PullRequestListItem[]> =>
  ghJsonAsync<PullRequestListItem[]>(
    "pr",
    "list",
    "--limit",
    String(limit),
    "--json",
    PR_LIST_FIELDS,
  );

export const setViewed = (pullRequestId: string, path: string, viewed: boolean): void => {
  const mutation = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
  const input = viewed ? "MarkFileAsViewedInput" : "UnmarkFileAsViewedInput";
  gh(
    "api",
    "graphql",
    "-f",
    `query=mutation($input: ${input}!) { ${mutation}(input: $input) { clientMutationId } }`,
    "-F",
    `input[pullRequestId]=${pullRequestId}`,
    "-F",
    `input[path]=${path}`,
  );
};

/**
 * Async `setViewed`, for the implicit per-path pushes fired off a reviewed
 * toggle's request path — those must never block on a `gh` round-trip.
 */
export const setViewedAsync = async (
  pullRequestId: string,
  path: string,
  viewed: boolean,
): Promise<void> => {
  const mutation = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
  const input = viewed ? "MarkFileAsViewedInput" : "UnmarkFileAsViewedInput";
  await execFileAsync(
    "gh",
    [
      "api",
      "graphql",
      "-f",
      `query=mutation($input: ${input}!) { ${mutation}(input: $input) { clientMutationId } }`,
      "-F",
      `input[pullRequestId]=${pullRequestId}`,
      "-F",
      `input[path]=${path}`,
    ],
    { maxBuffer: MAX_BUFFER },
  );
};

export const viewedStates = (repo: string, number: number): ViewedStatesMap => {
  const [owner, name] = repo.split("/");
  const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){
    repository(owner:$owner,name:$name){
      pullRequest(number:$number){
        files(first:100,after:$cursor){
          nodes{path viewerViewedState}
          pageInfo{hasNextPage endCursor}
        }
      }
    }
  }`;
  const result = ghJson<ViewedStatesPage | ViewedStatesPage[]>(
    "api",
    "graphql",
    "--paginate",
    "-f",
    `query=${query}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
    "-F",
    `number=${number}`,
    "--slurp",
  );
  const pages = Array.isArray(result) ? result : [result];
  return Object.fromEntries(
    pages.flatMap((page) =>
      page.data.repository.pullRequest.files.nodes.map((node) => [
        node.path,
        node.viewerViewedState,
      ]),
    ),
  );
};

/** Existing review threads, so the UI can show conversation alongside drafts. */
export const reviewComments = (repo: string, number: number): ReviewComment[] =>
  ghJson<RestComment[][]>(
    "api",
    `repos/${repo}/pulls/${number}/comments?per_page=100`,
    "--paginate",
    "--slurp",
  )
    .flat()
    .map((comment) => ({
      id: comment.id,
      path: comment.path,
      line: comment.line ?? comment.original_line ?? null,
      side: comment.side ?? "RIGHT",
      body: comment.body,
      author: comment.user?.login,
      createdAt: comment.created_at,
      inReplyTo: comment.in_reply_to_id ?? null,
      url: comment.html_url,
    }));

export const issueComments = (repo: string, number: number): IssueComment[] =>
  ghJson<RestIssueComment[][]>(
    "api",
    `repos/${repo}/issues/${number}/comments?per_page=100`,
    "--paginate",
    "--slurp",
  )
    .flat()
    .map((comment) => ({
      id: comment.id,
      body: comment.body,
      author: comment.user?.login,
      createdAt: comment.created_at,
    }));

export const replyToComment = (
  repo: string,
  number: number,
  commentId: number | string,
  body: string,
): unknown =>
  JSON.parse(
    execFileSync(
      "gh",
      [
        "api",
        "--method",
        "POST",
        `repos/${repo}/pulls/${number}/comments/${commentId}/replies`,
        "-f",
        `body=${body}`,
      ],
      { encoding: "utf8", maxBuffer: MAX_BUFFER },
    ),
  );

/**
 * Submits drafts as one GitHub review. `event` is COMMENT, APPROVE, or
 * REQUEST_CHANGES; comments anchor to the head commit's line numbers.
 */
export const submitReview = (
  repo: string,
  number: number,
  { event, body, comments, commitId }: SubmitReviewInput,
): unknown => {
  const payload = {
    event,
    body: body || undefined,
    commit_id: commitId,
    comments: comments.map((comment) => ({
      path: comment.path,
      body: comment.body,
      line: comment.line,
      side: comment.side ?? "RIGHT",
      ...(comment.startLine ? { start_line: comment.startLine, start_side: comment.side } : {}),
    })),
  };
  return JSON.parse(
    execFileSync(
      "gh",
      ["api", "--method", "POST", `repos/${repo}/pulls/${number}/reviews`, "--input", "-"],
      {
        encoding: "utf8",
        input: JSON.stringify(payload),
        maxBuffer: MAX_BUFFER,
      },
    ),
  );
};
