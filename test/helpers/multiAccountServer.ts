// A purr server serving two identities (multi-account core, spec §5): PR 1 bound to the
// default identity (octocat) by its first request and PR 2 bound to hubot, through the test
// hook. `startSingleIdentity` is the one-identity server: octocat
// signed in through purr's OAuth app, with sign-ins, refreshes and the keychain faked.

import type { CapabilitySource } from "../../src/providers/capabilities.ts";
import type { StartServerOptions } from "../../src/server.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { commitFile, initRepo, siblingPrUrl, startPrServer } from "./prServer.ts";
import { fakeGitHub, type FakeGitHub, type FakeGitHubOptions } from "./fakeGitHub.ts";
import type { FakeRecordedRequest } from "./fakeGitHubEngine.ts";
import { rawPrResponse } from "./rawPrFixture.ts";
import { writeStateFile } from "./stateFile.ts";
import { storageRoot } from "../../src/hostStorage.ts";
import { fingerprint } from "../../src/account/fingerprints.ts";
import { serializeCredential, type Lease, type Viewer } from "../../src/account/account.ts";
import { createDeviceFlow } from "../../src/account/deviceFlow.ts";
import { SecretStoreError } from "../../src/account/secrets.ts";
import { createInMemorySettingsStore } from "../../src/account/settings.ts";
import { GITHUB_ACCESS_TOKEN_URL, GITHUB_DEVICE_CODE_URL } from "@purr/constants";
import { createInMemorySecretStore } from "./accountFakes.ts";
import type { PrRef } from "../../src/sessions.ts";
import type { Deepener } from "../../src/deepen.ts";
import type { IdentityChoices } from "../../src/identityChoices.ts";
import type { PrOwners } from "../../src/prOwners.ts";
import {
  identitiesOf,
  serverControllersOf,
  sessionIdentitiesOf,
  sessionsOf,
  type PurrServer,
} from "../../src/server.ts";

export const hubot = { login: "hubot", userId: "U_hubot" };
export const asHubot = { userId: hubot.userId };
export const ref2: PrRef = { owner: "octo", repo: "smoke", number: 2 };

export const queryOf = (request: FakeRecordedRequest): string => JSON.stringify(request.body ?? "");

const emptyPage = { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] };

export const pullRequest = (fields: Record<string, unknown>): string =>
  JSON.stringify({ data: { repository: { pullRequest: fields } } });

/** A last-review read's answer with no reviews; GitHub says `login` is asking. */
export const reviewReadAnswer = (login: string): string =>
  JSON.stringify({
    data: {
      viewer: { login },
      repository: {
        pullRequest: { baseRef: null, reviews: emptyPage, timelineItems: { nodes: [] } },
      },
    },
  });

/**
 * Answers every review read, so `GET review` composes an empty review. While two or more
 * identities are stored, each read answers its asker's own login (another login would be a
 * rename), including an identity signed in after this ran; with one, every read answers
 * "author", as the single-identity guards record.
 */
export const answerReviews = (gh: FakeGitHub): void => {
  gh.respondAlways("viewer{login}", ({ login }) =>
    reviewReadAnswer(login !== null && gh.account.identities().length >= 2 ? login : "author"),
  );
  gh.respondAlways("reviews(states:[PENDING]", pullRequest({ reviews: { nodes: [] } }));
  gh.respondAlways("reviewThreads(first:50", pullRequest({ reviewThreads: emptyPage }));
  gh.respondAlways("comments(first:100", pullRequest({ comments: emptyPage }));
  gh.respondAlways("timelineItems(first:100", pullRequest({ timelineItems: emptyPage }));
  gh.respondAlways(
    "viewerViewedState",
    pullRequest({ files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }),
  );
};

/** GitHub's `RepositoryPermission` values, as `viewerPermission` answers them. */
export type ViewerPermission = "ADMIN" | "MAINTAIN" | "WRITE" | "TRIAGE" | "READ";

/** GitHub's `RepositoryVisibility` values, as `visibility` answers them. */
export type WireVisibility = "PRIVATE" | "INTERNAL" | "PUBLIC";

/** Who is involved in a PR, as one identity's `PurrPullRequestRouting` read sees it. */
export interface RoutingFixture {
  author?: string | null;
  requestedReviewers?: readonly string[];
  /** Team review requests (`"org/slug"`), or `null` for an unreadable reviewer node. */
  teamReviewers?: readonly (string | null)[];
  assignees?: readonly string[];
  participants?: readonly string[];
  latestReviewers?: readonly string[];
  body?: string;
  comments?: readonly string[];
  /** The repository's `viewerPermission`; null: absent. Default READ. */
  permission?: ViewerPermission | null;
  /** The repository's `visibility`; null: absent. Default PUBLIC. */
  visibility?: WireVisibility | null;
}

/** octocat requested, as every routing read answers unless a test says otherwise. */
export const DEFAULT_ROUTING: RoutingFixture = {
  author: "author",
  requestedReviewers: ["octocat"],
};

const nodesOf = <T>(items: readonly T[] | undefined) => ({ nodes: [...(items ?? [])] });

/**
 * GitHub's answer to `PurrPullRequestRouting`: the fixture's PR, a repository this identity
 * cannot see (`not-visible`), or a visible repository with no such PR (`no-such-pr`).
 */
export const routingAnswer = (answer: RoutingFixture | "not-visible" | "no-such-pr"): string => {
  if (answer === "not-visible") {
    return JSON.stringify({
      data: { repository: null },
      errors: [
        {
          type: "NOT_FOUND",
          path: ["repository"],
          message: "Could not resolve to a Repository with the name 'octo/smoke'.",
        },
      ],
    });
  }
  if (answer === "no-such-pr") {
    return JSON.stringify({
      data: { repository: { visibility: "PUBLIC", viewerPermission: "READ", pullRequest: null } },
      errors: [
        {
          type: "NOT_FOUND",
          path: ["repository", "pullRequest"],
          message: "Could not resolve to a PullRequest with the number of 2.",
        },
      ],
    });
  }
  const permission = answer.permission === undefined ? "READ" : answer.permission;
  const visibility = answer.visibility === undefined ? "PUBLIC" : answer.visibility;
  return JSON.stringify({
    data: {
      repository: {
        ...(visibility === null ? {} : { visibility }),
        ...(permission === null ? {} : { viewerPermission: permission }),
        pullRequest: {
          author: answer.author == null ? null : { login: answer.author },
          body: answer.body ?? "",
          reviewRequests: nodesOf([
            ...(answer.requestedReviewers ?? []).map((login) => ({
              requestedReviewer: { __typename: "User", login },
            })),
            ...(answer.teamReviewers ?? []).map((team) => {
              if (team === null) return { requestedReviewer: null };
              const slash = team.indexOf("/");
              const org = slash > 0 ? team.slice(0, slash) : "";
              const slug = slash > 0 ? team.slice(slash + 1) : "";
              return org && slug
                ? {
                    requestedReviewer: {
                      __typename: "Team",
                      organization: { login: org },
                      slug,
                    },
                  }
                : { requestedReviewer: { __typename: "Team" } };
            }),
          ]),
          assignees: nodesOf(answer.assignees?.map((login) => ({ login }))),
          latestReviews: nodesOf(answer.latestReviewers?.map((login) => ({ author: { login } }))),
          participants: nodesOf(answer.participants?.map((login) => ({ login }))),
          comments: nodesOf(answer.comments?.map((body) => ({ body }))),
        },
      },
      rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-09-01T01:00:00Z" },
    },
  });
};

/** GitHub's answer to `PurrRepoPermission`; null: no `viewerPermission`. */
export const permissionAnswer = (permission: ViewerPermission | null): string =>
  JSON.stringify({
    data: { repository: permission === null ? {} : { viewerPermission: permission } },
  });

/** Every routing read sent as `login` gets `answer` (later calls win). */
export const answerRoutingAs = (
  gh: Pick<FakeGitHub, "respondAlways">,
  login: string,
  answer: RoutingFixture | "not-visible" | "no-such-pr",
): void => {
  gh.respondAlways("PurrPullRequestRouting", routingAnswer(answer), { as: login });
};

/** Every write-access read sent as `login` gets `permission` (later calls win). */
export const answerPermissionAs = (
  gh: Pick<FakeGitHub, "respondAlways">,
  login: string,
  permission: ViewerPermission | null,
): void => {
  gh.respondAlways("PurrRepoPermission", permissionAnswer(permission), { as: login });
};

/**
 * The default answers for every identity: octocat is the requested reviewer and nobody may
 * write, so 4a's two-identity tests keep their default binding.
 */
export const answerRoutingByDefault = (gh: Pick<FakeGitHub, "respondAlways">): void => {
  gh.respondAlways("PurrPullRequestRouting", routingAnswer(DEFAULT_ROUTING));
  gh.respondAlways("PurrRepoPermission", permissionAnswer("READ"));
  gh.respondAlways("/user/orgs", "[]");
  gh.respondAlways("/user/teams", "[]");
  gh.respondAlways("/user/repos", "[]");
  gh.respondAlways("/search/issues", JSON.stringify({ total_count: 0 }));
};

/** PR `number`'s status read at `headOid`, with no checks of its own. */
export const statusAnswer = (
  number: number,
  headOid: string,
  updatedAt = "2026-09-01T00:09:00Z",
): string =>
  rawPrResponse({
    id: `PR_smoke${number}`,
    number,
    headRefOid: headOid,
    updatedAt,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    reviews: [],
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    state: "OPEN",
    isDraft: false,
  });

/** The session build's PR read of PR `number` at `headOid`, opened by `author`. */
export const prReadAnswer = (
  number: number,
  headOid: string,
  author = "author",
  options?: { isPrivate?: boolean; host?: string },
): string =>
  rawPrResponse({
    ...(options?.isPrivate !== undefined ? { isPrivate: options.isPrivate } : {}),
    id: `PR_smoke${number}`,
    number,
    title: `PR ${number}`,
    body: "",
    url: `https://${options?.host ?? "github.com"}/octo/smoke/pull/${number}`,
    author: { login: author },
    baseRefName: "main",
    headRefName: `feature-${number}`,
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    commits: [
      {
        oid: headOid,
        messageHeadline: "head",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "author" }],
      },
    ],
    files: [],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:09:00Z",
  });

/** Answers one session build's viewer and status reads of PR `number`, for requests sent as `login`. */
export const answerBuildReadsAs = (
  gh: FakeGitHub,
  number: number,
  headOid: string,
  login: string,
): void => {
  const as = { as: login };
  gh.respondWhen(
    "viewer { id login }",
    JSON.stringify({
      data: {
        viewer: { login },
        repository: { pullRequest: { reviews: { nodes: [] } } },
      },
    }),
    as,
  );
  gh.respondWhen("PurrPullRequestStatus", statusAnswer(number, headOid), as);
};

/** Answers one session build of PR `number` at `headOid` (opened by `author`), for requests sent as `login`. */
export const answerBuildAs = (
  gh: FakeGitHub,
  number: number,
  headOid: string,
  login: string,
  author = "author",
): void => {
  answerBuildReadsAs(gh, number, headOid, login);
  gh.respondWhen("query PurrPullRequest(", prReadAnswer(number, headOid, author), { as: login });
};

/** The server's test hooks, asserted present. */
export const hooksOf = (server: PurrServer) => {
  const hook = sessionIdentitiesOf(server);
  const sessions = sessionsOf(server);
  const identities = identitiesOf(server);
  const controllers = serverControllersOf(server);
  assert.ok(hook && sessions && identities && controllers, "the server registers its test hooks");
  return { hook, sessions, identities, controllers };
};

/** Readies PR 2 for a first open: its head on the remote and its state file. */
export const readyPr2 = (root: string, headOid: string): void => {
  execFileSync("git", ["-C", root, "push", "-qf", "origin", `${headOid}:refs/pull/2/head`]);
  writeStateFile(storageRoot("state", "github.com"), "octo/smoke", 2, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: root,
  });
};

/** A server whose stored identities are octocat (active) and `options.others`; no PR opened yet. */
export const startWith = async (
  t: TestContext,
  prefix: string,
  options: FakeGitHubOptions,
  server: {
    deepen?: (gh: FakeGitHub) => Deepener;
    wrapChoices?: (choices: IdentityChoices) => IdentityChoices;
    reachRefresh?: boolean;
    owners?: PrOwners;
    capabilities?: CapabilitySource;
    local?: Pick<StartServerOptions, "providers">;
    ai?: StartServerOptions["ai"];
  } = {},
) => {
  const root = initRepo(t, prefix);
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const gh: FakeGitHub = fakeGitHub(t, options);
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    ...(server.deepen ? { deepen: server.deepen(gh) } : {}),
    ...(server.wrapChoices ? { wrapChoices: server.wrapChoices } : {}),
    ...(server.reachRefresh !== undefined ? { reachRefresh: server.reachRefresh } : {}),
    ...(server.owners ? { owners: server.owners } : {}),
    ...(server.capabilities ? { capabilities: server.capabilities } : {}),
    ...(server.local ? { local: server.local } : {}),
    ...(server.ai ? { ai: server.ai } : {}),
  });
  answerReviews(gh);
  answerRoutingByDefault(gh);
  const pr2 = siblingPrUrl(started.pr, 2);
  return { ...started, ...hooksOf(started.server), root, base, head, pr2 };
};

/** A server with PR 1 open as the default identity and PR 2 open as hubot, both with a review read. */
export const startTwoIdentities = async (t: TestContext, prefix: string) => {
  const root = initRepo(t, prefix);
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const gh: FakeGitHub = fakeGitHub(t, { others: [hubot] });
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  answerReviews(gh);
  answerRoutingByDefault(gh);
  const hook = sessionIdentitiesOf(started.server);
  const identities = identitiesOf(started.server);
  const sessions = sessionsOf(started.server);
  const controllers = serverControllersOf(started.server);
  assert.ok(hook && identities && sessions && controllers, "the server registers its test hooks");
  const pr1 = started.pr;
  const pr2 = siblingPrUrl(pr1, 2);
  assert.equal((await fetch(`${pr1}/session`)).status, 200);
  assert.equal((await fetch(`${pr1}/review`)).status, 200);
  await gh.idle();

  execFileSync("git", ["-C", root, "push", "-qf", "origin", `${head.oid}:refs/pull/2/head`]);
  writeStateFile(storageRoot("state", "github.com"), "octo/smoke", 2, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: root,
  });
  await hook.rebind(ref2, asHubot);
  const hubotCtx = identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  answerBuildAs(gh, 2, head.oid, hubot.login);
  const opened = await fetch(`${pr2}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());
  assert.equal((await fetch(`${pr2}/review`)).status, 200);
  await gh.idle();
  return {
    ...started,
    root,
    base,
    head,
    hook,
    identities,
    sessions,
    controllers,
    hubotCtx,
    pr1,
    pr2,
    ref1: started.ref,
  };
};

export type TwoIdentities = Awaited<ReturnType<typeof startTwoIdentities>>;

/** Moves hubot's generation: its token is reported unauthorized. */
export const moveHubot = async (s: TwoIdentities): Promise<void> => {
  const before = s.hubotCtx.account.generation();
  const lease = await s.hubotCtx.account.lease();
  await s.hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.ok(s.hubotCtx.account.generation() > before, "hubot's generation moved");
};

/** Moves the default identity's generation: it switches to another user. */
export const moveDefault = async (gh: FakeGitHub, login: string): Promise<void> => {
  const before = gh.account.generation();
  await gh.account.switchUser(`token_${login}`, { id: `U_${login}`, login });
  assert.ok(gh.account.generation() > before, "the default generation moved");
};

/** Waits until `check` holds, or fails after `timeoutMs` (~3 s by default). */
export const eventually = async (
  check: () => boolean,
  what: string,
  timeoutMs = 3_000,
): Promise<void> => {
  for (let i = 0; i < timeoutMs / 20; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
};

/** The OAuth app's client id in the single-identity server. */
const SINGLE_CLIENT_ID = "client_purr";
/** How long the fake's app tokens live (GitHub's default for expiring user tokens). */
export const APP_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

/** What the fake token endpoint answers to the next refresh: a new token, or a refusal. */
export type RefreshAnswer = { token: string } | { error: string };

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** An OAuth endpoint's JSON answer. */
const oauthJson = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

const tokenOf = (lease: Lease): string | null =>
  lease.profile.rest === null ? null : lease.authorize(lease.profile.rest);

/**
 * A server with one identity: octocat signed in through purr's OAuth app (source "app"),
 * its credential in a fake keychain, PR 1 not opened yet. Sign-ins go through the real
 * device-flow route over a fake OAuth endpoint; GitHub's viewer check answers from a token
 * table. Records the OAuth calls and viewer checks it answers. `launch`: the server is
 * launched on PR 1, which it pre-opens.
 */
export const startSingleIdentity = async (
  t: TestContext,
  prefix: string,
  options: {
    launch?: boolean;
    defaultIdentityChoices?: boolean;
    beforeStart?: (stateDirectory: string) => void;
  } = {},
) => {
  const root = initRepo(t, prefix);
  const base = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");

  // oxlint-disable-next-line purr/no-adhoc-state -- test fake: who each token belongs to
  const viewers = new Map<string, Viewer>([
    ["token_octocat", { id: "U_octocat", login: "octocat" }],
  ]);
  const oauthCalls: string[] = [];
  const viewerChecks: string[] = [];
  /** Tokens the device flow hands out, in order: one per sign-in. */
  const deviceTokens: string[] = [];
  /** Answers to refreshes, in order. */
  const refreshAnswers: RefreshAnswer[] = [];
  let refreshes = 0;
  const keychain = { refusing: false };
  // The device flow's wait before its poll, released when the user approves.
  let approve: (() => void) | null = null;

  const oauthFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    if (url === GITHUB_DEVICE_CODE_URL) {
      oauthCalls.push("device code");
      return oauthJson({
        device_code: "dev_code",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === GITHUB_ACCESS_TOKEN_URL && params.get("grant_type") === "refresh_token") {
      const answer = refreshAnswers.shift();
      if (answer === undefined) throw new Error("unexpected token refresh");
      oauthCalls.push(`refresh: ${"error" in answer ? answer.error : "new token"}`);
      if ("error" in answer) return oauthJson({ error: answer.error });
      refreshes++;
      return oauthJson({
        access_token: answer.token,
        refresh_token: `refresh_${answer.token}_${refreshes}`,
        expires_in: APP_TOKEN_TTL_MS / 1000,
        token_type: "bearer",
      });
    }
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      const token = deviceTokens.shift();
      if (token === undefined) throw new Error("unexpected device-flow poll");
      oauthCalls.push("device token");
      return oauthJson({
        access_token: token,
        refresh_token: `refresh_${token}`,
        expires_in: APP_TOKEN_TTL_MS / 1000,
        token_type: "bearer",
      });
    }
    throw new Error(`unexpected OAuth request to ${url}`);
  };

  const secrets = createInMemorySecretStore();
  secrets.data.set(
    "github.com:U_octocat",
    serializeCredential({
      accessToken: "token_octocat",
      refreshToken: "refresh_token_octocat",
      expiresAt: 1_000_000 + APP_TOKEN_TTL_MS,
      clientId: SINGLE_CLIENT_ID,
    }),
  );
  secrets.get = async (name: string): Promise<string | null> => {
    if (keychain.refusing) throw new SecretStoreError("keychain is locked");
    return secrets.data.get(name) ?? null;
  };
  const settings = createInMemorySettingsStore({
    mode: { source: "app" },
    activeUserId: "U_octocat",
    identities: [
      {
        userId: "U_octocat",
        login: "octocat",
        source: "app",
        confirmed: true,
        addedAt: new Date(0).toISOString(),
      },
    ],
  });

  const gh: FakeGitHub = fakeGitHub(t, {
    secrets,
    settings,
    clientId: SINGLE_CLIENT_ID,
    fetch: oauthFetch,
    fetchViewer: async (lease) => {
      const token = tokenOf(lease);
      const viewer = token === null ? undefined : viewers.get(token);
      viewerChecks.push(viewer?.login ?? "401");
      if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
      return viewer;
    },
  });
  const deviceFlow = createDeviceFlow({
    account: gh.account,
    clientId: SINGLE_CLIENT_ID,
    fetch: oauthFetch,
    now: gh.account.now,
    // The poll waits until the test approves; that poll gets the token.
    sleep: (_ms, signal) =>
      new Promise<void>((resolve, reject) => {
        approve = resolve;
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    deviceFlow,
    reachRefresh: true,
    ...(options.launch ? { launch: true } : {}),
    ...(options.defaultIdentityChoices ? { defaultIdentityChoices: true } : {}),
    ...(options.beforeStart ? { beforeStart: options.beforeStart } : {}),
  });
  answerReviews(gh);
  const identities = identitiesOf(started.server);
  assert.ok(identities, "the server registers its identity contexts");
  await gh.account.ready;
  assert.equal(gh.account.state().kind, "signed-in");
  return {
    ...started,
    root,
    base,
    head,
    identities,
    secrets,
    keychain,
    oauthCalls,
    viewerChecks,
    refreshAnswers,
    /** The next device-flow sign-in gets `token`, which GitHub says is `viewer`'s. */
    nextSignIn: (token: string, viewer: Viewer): void => {
      viewers.set(token, viewer);
      deviceTokens.push(token);
    },
    /** The user approves the pending device-flow sign-in: its poll runs now. */
    approveSignIn: async (): Promise<void> => {
      await eventually(() => approve !== null, "a device flow waiting to poll");
      const release = approve;
      approve = null;
      release?.();
    },
    /** Tells the fake's viewer check that `token` is `viewer`'s (a refreshed token). */
    knowToken: (token: string, viewer: Viewer): void => {
      viewers.set(token, viewer);
    },
  };
};

export type SingleIdentity = Awaited<ReturnType<typeof startSingleIdentity>>;
