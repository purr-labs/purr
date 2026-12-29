// One identity, end to end (tab identity, PR 4a, Task 1): what a single signed-in user sees
// today through open, refresh, a write, the offline outbox and its replay, a rejected token,
// signing back in, a keychain refusal and Try again, signing out and in as the same user,
// and signing in as another user. Recorded on the base (PR 3); every later task of the plan
// runs it unchanged, so one identity keeps behaving exactly as it does here (spec §12).
//
// After each step the log records:
//   - github: every fake-GitHub request, as its operation and the login it was sent as;
//   - oauth: the calls to GitHub's OAuth endpoints (device flow, token refresh);
//   - viewer: the viewer checks that verify a new token, as the login GitHub answered;
//   - secretReads: keychain reads in the step, per key (refused reads included);
//   - answers: each purr route's status and `code`, and whether its `X-Purr-Account` equals
//     `account.revision()` once read (`rev=current` / `rev=stale`);
//   - live: `identitiesOf(server).live().length`;
//   - account: the default account's state.
//
// Normalized so it is deterministic and only behaviour shows: GraphQL requests are named by
// their operation (or, when anonymous, by the first field under `pullRequest`), so
// variables, cursors, node ids and timestamps never appear; no token, revision, uuid or
// clock value is logged (revisions are compared, not printed). Request order is kept: it
// was identical over repeated runs, including six runs in parallel under CPU load, because
// each step's requests come from one flow whose concurrency the code fixes. Routes ending in
// `/acting` are left out, so the PR identity route added later (Task 5) does not change the
// log.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { HostEntry } from "@purr/api-types";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import {
  APP_TOKEN_TTL_MS,
  eventually,
  startSingleIdentity,
  type SingleIdentity,
} from "./helpers/multiAccountServer.ts";

interface StepLog {
  step: string;
  github: string[];
  oauth: string[];
  viewer: string[];
  secretReads: Record<string, number>;
  answers: string[];
  live: number;
  account: string;
}

const queryText = (body: unknown): string =>
  typeof body === "object" && body !== null && "query" in body && typeof body.query === "string"
    ? body.query
    : JSON.stringify(body);

/** A request as its operation: a GraphQL operation name, else the first field it selects. */
const operationOf = (request: FakeRecordedRequest): string => {
  if (request.endpoint !== "graphql") return `${request.method} ${request.path}`;
  const query = queryText(request.body);
  const named = /^\s*(query|mutation)\s+(\w+)/.exec(query);
  if (named) return `${named[1]} ${named[2]}`;
  const mutation = /^\s*mutation\b[^{]*\{\s*(\w+)/.exec(query);
  if (mutation) return `mutation ${mutation[1]}`;
  const field = /pullRequest\([^)]*\)\s*\{\s*(\w+)/.exec(query);
  return field ? `query pullRequest.${field[1]}` : `query ${query.replace(/\s+/g, " ")}`;
};

const accountOf = (s: SingleIdentity): string => {
  const state = s.gh.account.state();
  if (state.kind === "signed-in") return `signed-in ${state.principal.login}`;
  if (state.kind === "signed-out") return `signed-out ${state.reason}`;
  return state.kind;
};

const asRecord = (text: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? { ...value } : {};
  } catch {
    return {};
  }
};

/** The only server's own entry: its accounts and its connection. */
const SERVER = "/api/hosts/github.com";

/** What `answer` says of the server once it is ready; undefined where it isn't a server's entry. */
const readyIn = (answer: Record<string, unknown>) => {
  if (!Array.isArray(answer.hosts)) return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON
  const [entry] = answer.hosts as HostEntry[];
  return entry?.state.phase === "ready" ? entry.state : undefined;
};

/**
 * Drives purr's routes as the web client does and records the log, one entry per step.
 * `namesIdentity`: PR requests name the tab's identity (`X-Purr-Identity`) from the PR's
 * acting answer, as the web client sends them. The answer is read before the first PR
 * request and again once the account's revision moved (the client re-reads a default-served
 * PR's answer on an account change); a 409 `identity-changed` re-reads it and sends a read
 * again, once, as the client's api layer does (a write is not sent again).
 */
const recorder = (s: SingleIdentity, { namesIdentity = false } = {}) => {
  const log: StepLog[] = [];
  const origin = new URL(s.pr).origin;
  let requestsSeen = 0;
  let oauthSeen = 0;
  let viewerSeen = 0;
  let readsSeen: Record<string, number> = {};
  let answers: string[] = [];
  let acting: { identityKey: string | null; revision: string } | null = null;
  /** With `namesIdentity`: the PR requests sent naming an identity, and those naming none. */
  const prRequests: { named: number; unnamed: string[] } = { named: 0, unnamed: [] };

  const readActing = async (): Promise<void> => {
    const res = await fetch(`${s.pr}/acting`);
    const parsed = asRecord(await res.text());
    acting = {
      identityKey: typeof parsed.identityKey === "string" ? parsed.identityKey : null,
      revision: typeof parsed.revision === "string" ? parsed.revision : "",
    };
  };

  /** `path`: under the PR (`/review`) or the whole app (`/api/hosts/<host>`). Writes send the revision. */
  const call = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    const prPath = !path.startsWith("/api/");
    const send = async (): Promise<Response> => {
      if (namesIdentity && prPath && acting?.revision !== s.gh.account.revision()) {
        await readActing();
      }
      const identity = namesIdentity && prPath ? (acting?.identityKey ?? null) : null;
      const headers: Record<string, string> = {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-purr-account": s.gh.account.revision() } : {}),
        ...(identity !== null ? { "x-purr-identity": identity } : {}),
      };
      if (namesIdentity && prPath) {
        // Counted from the headers as sent.
        if (headers["x-purr-identity"] === undefined) {
          prRequests.unnamed.push(`${method} ${path} (${accountOf(s)})`);
        } else prRequests.named += 1;
      }
      return fetch(prPath ? `${s.pr}${path}` : `${origin}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    };
    let res = await send();
    let parsed = asRecord(await res.text());
    if (namesIdentity && res.status === 409 && parsed.code === "identity-changed") {
      answers.push(`${method} ${path} → 409 identity-changed`);
      acting = null;
      if (method === "GET") {
        res = await send();
        parsed = asRecord(await res.text());
      }
    }
    if (!new URL(path, origin).pathname.endsWith("/acting")) {
      // A server's own entry names the revision in its accounts, not in a header.
      const server = readyIn(parsed);
      const accounts: Record<string, unknown> = server === undefined ? parsed : { ...server.auth };
      const facts = [
        typeof parsed.code === "string" ? parsed.code : null,
        res.status >= 500 && typeof parsed.error === "string" ? `"${parsed.error}"` : null,
        typeof accounts.state === "string"
          ? `auth ${accounts.state}/${String(accounts.reason)}/${String(accounts.login)}`
          : null,
        server === undefined ? null : `outbox ${server.connectivity.outboxCount}`,
        (server?.auth.revision ?? res.headers.get("x-purr-account")) === s.gh.account.revision()
          ? "rev=current"
          : "rev=stale",
      ].filter((fact) => fact !== null);
      answers.push(`${method} ${path} → ${res.status} ${facts.join(" ")}`);
    }
    return parsed;
  };

  const step = async (name: string): Promise<void> => {
    await s.gh.idle();
    const requests = s.gh.requests().slice(requestsSeen);
    requestsSeen += requests.length;
    const reads = s.gh.account.secretReads();
    const readDelta: Record<string, number> = {};
    for (const [key, count] of Object.entries(reads)) {
      const delta = count - (readsSeen[key] ?? 0);
      if (delta !== 0) readDelta[key] = delta;
    }
    readsSeen = reads;
    log.push({
      step: name,
      github: requests.map((r) => `${operationOf(r)} as ${r.login ?? "unverified"}`),
      oauth: s.oauthCalls.slice(oauthSeen),
      viewer: s.viewerChecks.slice(viewerSeen),
      secretReads: readDelta,
      answers,
      live: s.identities.live().length,
      account: accountOf(s),
    });
    oauthSeen = s.oauthCalls.length;
    viewerSeen = s.viewerChecks.length;
    answers = [];
  };

  return { log, call, step, prRequests };
};

const EXPECTED: StepLog[] = [
  {
    step: "0 boot",
    github: [],
    oauth: [],
    viewer: [],
    secretReads: { "github.com:U_octocat": 1 },
    answers: [],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "1 open PR 1",
    github: [
      "query PurrPullRequest as octocat",
      "query pullRequest.baseRef as octocat",
      "query pullRequest.commits as octocat",
      "query pullRequest.files as octocat",
      "query PurrPullRequestStatus as octocat",
      "query pullRequest.baseRefName as octocat",
      "query pullRequest.reviews as octocat",
      "query pullRequest.reviewThreads as octocat",
      "query pullRequest.comments as octocat",
      "query pullRequest.timelineItems as octocat",
    ],
    oauth: [],
    viewer: [],
    secretReads: {},
    answers: ["GET /session → 200 rev=current", "GET /review → 200 rev=current"],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "2 refresh",
    github: [
      "query PurrPullRequest as octocat",
      "query pullRequest.files as octocat",
      "query pullRequest.commits as octocat",
      "query pullRequest.baseRef as octocat",
    ],
    oauth: [],
    viewer: [],
    secretReads: {},
    answers: ["POST /refresh → 200 rev=current"],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "3 post a comment",
    github: [
      "mutation addComment as octocat",
      "query PurrPullRequestStatus as octocat",
      "query pullRequest.reviews as octocat",
      "query pullRequest.reviewThreads as octocat",
      "query pullRequest.comments as octocat",
      "query pullRequest.timelineItems as octocat",
    ],
    oauth: [],
    viewer: [],
    secretReads: {},
    answers: ["POST /review/conversation → 200 rev=current"],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "4 offline: the comment is queued",
    github: [],
    oauth: [],
    viewer: [],
    secretReads: {},
    answers: [
      "POST /review/conversation → 200 rev=current",
      "GET /api/hosts/github.com → 200 auth signed-in/null/octocat outbox 1 rev=current",
    ],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "5 online: the outbox replays",
    github: ["mutation addComment as octocat"],
    oauth: [],
    viewer: [],
    secretReads: {},
    answers: ["GET /api/hosts/github.com → 200 auth signed-in/null/octocat outbox 0 rev=current"],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "6 GitHub rejects the token",
    github: [
      "query pullRequest.reviews as octocat",
      "query pullRequest.reviewThreads as octocat",
      "query pullRequest.comments as octocat",
      "query pullRequest.timelineItems as octocat",
    ],
    oauth: ["refresh: bad_refresh_token"],
    viewer: [],
    secretReads: { "github.com:U_octocat": 2 },
    answers: [
      'GET /review?refresh=1 → 500 "Bad credentials" rev=current',
      "GET /review?refresh=1 → 401 signed-out rev=current",
      "GET /api/hosts/github.com → 200 auth signed-out/rejected/null outbox 0 rev=current",
    ],
    live: 1,
    account: "signed-out rejected",
  },
  {
    step: "7 sign back in",
    github: [],
    oauth: ["device code", "device token"],
    viewer: ["octocat"],
    secretReads: { "github.com:U_octocat": 1 },
    answers: [
      "POST /api/hosts/github.com/auth/device → 200 rev=current",
      "GET /api/hosts/github.com → 200 auth signed-in/null/octocat outbox 0 rev=current",
    ],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "8 read again",
    github: [
      "query pullRequest.baseRef as octocat",
      "query pullRequest.reviews as octocat",
      "query pullRequest.reviewThreads as octocat",
      "query pullRequest.comments as octocat",
      "query pullRequest.timelineItems as octocat",
      "query pullRequest.reviews as octocat",
      "query pullRequest.reviewThreads as octocat",
      "query pullRequest.comments as octocat",
      "query pullRequest.timelineItems as octocat",
      "query pullRequest.files as octocat",
    ],
    oauth: [],
    viewer: [],
    secretReads: {},
    answers: ["GET /review → 200 rev=current"],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "9 keychain refuses, then Try again",
    github: [
      "query pullRequest.baseRef as octocat",
      "query pullRequest.reviews as octocat",
      "query pullRequest.reviewThreads as octocat",
      "query pullRequest.comments as octocat",
      "query pullRequest.timelineItems as octocat",
      "query pullRequest.reviews as octocat",
      "query pullRequest.reviewThreads as octocat",
      "query pullRequest.comments as octocat",
      "query pullRequest.timelineItems as octocat",
      "query pullRequest.files as octocat",
    ],
    oauth: ["refresh: new token"],
    viewer: ["octocat"],
    // The refused read, Try again's, and the refresh's two: before its request and, since others
    // may save during the request, again before it saves. None opens the keychain once more: the
    // vault's key is read once per process.
    secretReads: { "github.com:U_octocat": 4 },
    answers: [
      "GET /review?refresh=1 → 401 signed-out rev=current",
      "GET /api/hosts/github.com → 200 auth signed-out/keychain/null outbox 0 rev=current",
      "POST /api/hosts/github.com/auth/keychain-retry → 200 auth signed-in/null/octocat rev=current",
      "GET /review → 200 rev=current",
    ],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "10 sign out, sign in as the same user",
    github: [
      "query pullRequest.baseRef as octocat",
      "query pullRequest.reviews as octocat",
      "query pullRequest.reviewThreads as octocat",
      "query pullRequest.comments as octocat",
      "query pullRequest.timelineItems as octocat",
      "query pullRequest.reviews as octocat",
      "query pullRequest.reviewThreads as octocat",
      "query pullRequest.comments as octocat",
      "query pullRequest.timelineItems as octocat",
      "query pullRequest.files as octocat",
    ],
    oauth: ["device code", "device token"],
    viewer: ["octocat"],
    secretReads: { "github.com:U_octocat": 1 },
    answers: [
      "POST /api/hosts/github.com/auth/sign-out → 200 auth signed-out/user/null rev=current",
      "GET /review → 401 signed-out rev=current",
      "POST /api/hosts/github.com/auth/device → 200 rev=current",
      "GET /api/hosts/github.com → 200 auth signed-in/null/octocat outbox 0 rev=current",
      "GET /review → 200 rev=current",
    ],
    live: 1,
    account: "signed-in octocat",
  },
  {
    step: "11 sign out, sign in as hubot, post",
    github: [
      "query pullRequest.baseRef as hubot",
      "mutation addComment as hubot",
      "query pullRequest.reviews as hubot",
      "query pullRequest.reviewThreads as hubot",
      "query pullRequest.comments as hubot",
      "query pullRequest.timelineItems as hubot",
      "query PurrPullRequestStatus as hubot",
      "query pullRequest.reviews as hubot",
      "query pullRequest.reviewThreads as hubot",
      "query pullRequest.comments as hubot",
      "query pullRequest.timelineItems as hubot",
      "query pullRequest.files as hubot",
    ],
    oauth: ["device code", "device token"],
    viewer: ["hubot"],
    secretReads: { "github.com:U_hubot": 1 },
    answers: [
      "POST /api/hosts/github.com/auth/sign-out → 200 auth signed-out/user/null rev=current",
      "POST /api/hosts/github.com/auth/device → 200 rev=current",
      "GET /api/hosts/github.com → 200 auth signed-in/null/hubot outbox 0 rev=current",
      "POST /review/conversation → 200 rev=current",
    ],
    live: 1,
    account: "signed-in hubot",
  },
];

/** The scripted run, steps 0 to 11, through `recorder`'s `call` and `step`. */
/** `beforeLastPost`: runs just before the last step's post, whose answer the script returns. */
const runScript = async (
  s: SingleIdentity,
  { call, step }: Pick<ReturnType<typeof recorder>, "call" | "step">,
  { beforeLastPost }: { beforeLastPost?: () => void } = {},
): Promise<Record<string, unknown>> => {
  /** The device flow, approved at once, gets `token`, which GitHub says is `login`'s. */
  const signIn = async (token: string, login: string): Promise<void> => {
    s.nextSignIn(token, { id: `U_${login}`, login });
    await call("POST", "/api/hosts/github.com/auth/device");
    await s.approveSignIn();
    await eventually(() => accountOf(s) === `signed-in ${login}`, `signed in as ${login}`);
    await call("GET", SERVER);
  };
  const outboxDrained = async (): Promise<void> => {
    for (let i = 0; i < 150; i++) {
      if (readyIn(await call("GET", SERVER))?.connectivity.outboxCount === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail("the outbox never drained");
  };

  await step("0 boot");

  await call("GET", "/session");
  await call("GET", "/review");
  await step("1 open PR 1");

  s.answerOpen();
  await call("POST", "/refresh");
  await step("2 refresh");

  s.gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C1" } } } } }),
  );
  await call("POST", "/review/conversation", { body: "Posted online" });
  await step("3 post a comment");

  s.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
  await call("POST", "/review/conversation", { body: "Queued offline" });
  await call("GET", SERVER);
  await step("4 offline: the comment is queued");

  s.gh.connectivity.reportGitHubSuccess();
  await outboxDrained();
  await step("5 online: the outbox replays");

  // GitHub refuses the token, and its refresh token with it.
  s.gh.rejectToken("token_octocat");
  s.refreshAnswers.push({ error: "bad_refresh_token" });
  await call("GET", "/review?refresh=1");
  await call("GET", "/review?refresh=1");
  await call("GET", SERVER);
  await step("6 GitHub rejects the token");

  await signIn("token_octocat_2", "octocat");
  await step("7 sign back in");

  await call("GET", "/review");
  await step("8 read again");

  // The token expires; refreshing it reads the keychain, which refuses until Try again.
  s.gh.account.advance(APP_TOKEN_TTL_MS + 1);
  s.keychain.refusing = true;
  await call("GET", "/review?refresh=1");
  await call("GET", SERVER);
  s.keychain.refusing = false;
  s.refreshAnswers.push({ token: "token_octocat_3" });
  s.knowToken("token_octocat_3", { id: "U_octocat", login: "octocat" });
  await call("POST", "/api/hosts/github.com/auth/keychain-retry");
  await call("GET", "/review");
  await step("9 keychain refuses, then Try again");

  await call("POST", "/api/hosts/github.com/auth/sign-out");
  await call("GET", "/review");
  await signIn("token_octocat_4", "octocat");
  await call("GET", "/review");
  await step("10 sign out, sign in as the same user");

  await call("POST", "/api/hosts/github.com/auth/sign-out");
  await signIn("token_hubot", "hubot");
  beforeLastPost?.();
  const posted = await call("POST", "/review/conversation", { body: "Posted as hubot" });
  await step("11 sign out, sign in as hubot, post");
  return posted;
};

void test("one identity: open, write, outbox, rejection, keychain refusal and signing in again", async (t) => {
  const s = await startSingleIdentity(t, "purr-single-identity-");
  const rec = recorder(s);
  await runScript(s, rec);
  assert.deepEqual(rec.log, EXPECTED);
});

void test("a post's own reread goes ahead of the background Viewed read: three GraphQL requests left after its status read confirm it", async (t) => {
  const s = await startSingleIdentity(t, "purr-single-identity-quota-");
  const posted = await runScript(s, recorder(s), {
    beforeLastPost: () => s.gh.limitGraphqlAfter("PurrPullRequestStatus", 3),
  });
  assert.equal(posted.offline, undefined, JSON.stringify(posted).slice(0, 300));
  assert.equal(posted.writeUnconfirmed, undefined);
});

/**
 * The same run with PR requests naming the tab's identity from its acting answer, as the
 * web client sends them. The plan allows one difference from the header-less log: the
 * `GET …/acting` reads, which make no GitHub request and are left out of the log.
 */
const EXPECTED_NAMED: StepLog[] = EXPECTED;

void test("one identity, PR requests naming the tab's identity: the same log", async (t) => {
  const s = await startSingleIdentity(t, "purr-single-identity-named-");
  const rec = recorder(s, { namesIdentity: true });
  await runScript(s, rec);
  assert.deepEqual(rec.log, EXPECTED_NAMED);
  // Every PR request named the identity by the key the acting answer gave, but the one sent
  // while signed out, when the answer names none...
  assert.equal(rec.prRequests.named, 12);
  assert.deepEqual(rec.prRequests.unnamed, ["GET /review (signed-out user)"]);
  // ...and the server reads that name: another identity's key is refused.
  const other = await fetch(`${s.pr}/review`, {
    headers: { "x-purr-identity": "github:github.com:U_someone_else" },
  });
  assert.equal(other.status, 409);
  assert.equal(asRecord(await other.text()).code, "identity-changed");
});
