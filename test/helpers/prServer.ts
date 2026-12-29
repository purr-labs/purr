// Reusable harness for tests that drive a PR-scoped route against a REAL
// server (`startServer`): a local `origin` + clone standing in for GitHub, a
// fake `gh` answering the PR's REST/GraphQL shape, and a seeded state file
// pointing at the clone. Extracted from `marks.test.ts`'s batch-route test,
// which several other `*Route.test.ts` files duplicate the shape of.

import { sessionChangeOf } from "./sessionChange.ts";
import { PROVIDER_COLUMNS, type CapabilitySource } from "../../src/providers/capabilities.ts";
import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpDir } from "./tmp.ts";
import { fakeGitHub, githubFor, type FakeGitHub } from "./fakeGitHub.ts";
import { writeStateFile } from "./stateFile.ts";
import { storageRoot } from "../../src/hostStorage.ts";
import {
  fileIdentityChoices,
  IDENTITY_CHOICES_FILE,
  type IdentityChoices,
} from "../../src/identityChoices.ts";
import {
  fileIdentityReach,
  IDENTITY_REACH_FILE,
  type IdentityReachStore,
} from "../../src/reach.ts";
import type { JsonFileSystem } from "../../src/jsonFileStore.ts";
import type { Server } from "node:http";
import {
  sessionIdentitiesOf,
  startServer,
  type PurrServer,
  type StartServerOptions,
} from "../../src/server.ts";
import { resetForTests as resetConnectivity } from "../../src/connectivity.ts";
import { resetForTests as resetViewedSync } from "../../src/viewedSync.ts";
import type { GitHubSession } from "../../src/review.ts";
import type { ReviewState } from "../../src/state.ts";
import type { PrOwners } from "../../src/prOwners.ts";
import type { BoundDeps, PrRef } from "../../src/sessions.ts";
import type { Account } from "../../src/account/account.ts";
import type { DeviceFlowManager } from "../../src/account/deviceFlow.ts";
import type { Deepener } from "../../src/deepen.ts";
import { fakeAccount } from "./fakeGitHubEngine.ts";
import { testLedger } from "./ledger.ts";
import { createScopeDeps } from "../../src/scopeResolver.ts";
import { createDisposerScope } from "../../src/cache.ts";
import { builderGitInit, builderGitQuiet } from "./fixtureGit.ts";
import { builtLocator } from "./builtKeys.ts";
import { prApiPath } from "@purr/api-types";
import { rawPrResponse } from "./rawPrFixture.ts";

/** Whether a file-system call names the remembered-choices file (the `choicesFsCalls` spy). */
const namesChoices = (...paths: unknown[]): boolean =>
  paths.some((p) => String(p).includes(IDENTITY_CHOICES_FILE));

/** Whether a file-system call names the persisted-reach file (the `reachFsCalls` spy). */
const namesReach = (...paths: unknown[]): boolean =>
  paths.some((p) => String(p).includes(IDENTITY_REACH_FILE));

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

/**
 * Resolves once `server` has received a request for `method` and `path` (its headers; a body
 * may still be on its way). purr's own handler is the server's first `request` listener, so it
 * has run up to its first await by then: a PR route's resolution is queued behind every earlier
 * one of the same PR. A test that needs the resolution itself done also waits a macrotask.
 */
export const requestReached = (server: Server, method: string, path: string): Promise<void> => {
  const reached = Promise.withResolvers<void>();
  const listener = (req: { method?: string; url?: string }): void => {
    if (req.method !== method || new URL(req.url ?? "/", "http://x").pathname !== path) return;
    server.off("request", listener);
    reached.resolve();
  };
  server.on("request", listener);
  return reached.promise;
};

/**
 * A fresh clone of an empty bare "origin" at a path shaped like
 * `github.com/octo/smoke.git`, so `git.remoteRepoOf` (which parses the
 * `origin` remote's URL rather than resolving it over the network)
 * recognizes the clone as `octo/smoke` without any real GitHub access.
 * `startPrServer` pushes this clone's commits back into that origin, because
 * the session build's `fetchPullRequestFull` runs a real
 * `git fetch origin <ref>` (see `src/git.ts`), not a stub.
 */
export const initRepo = (t: TestContext, prefix: string): string => {
  const root = tmpDir(t, prefix);
  const originDir = join(root, "github.com", "octo", "smoke.git");
  mkdirSync(originDir, { recursive: true });
  builderGitInit("init", "-q", "--bare", "-b", "main", originDir);
  const cloneDir = join(root, "clone");
  builderGitQuiet(
    "clone",
    "-c",
    "user.name=tester",
    "-c",
    "user.email=tester@example.com",
    "-q",
    originDir,
    cloneDir,
  );
  return cloneDir;
};

export const commitFile = (
  root: string,
  path: string,
  content: string | null,
  message: string,
): { oid: string; blob: string } => {
  const file = join(root, path);
  if (content === null) {
    git(root, "rm", "-q", path);
  } else {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    git(root, "add", path);
  }
  git(root, "commit", "-qm", message);
  if (content === null) {
    const oid = git(root, "rev-parse", "HEAD");
    return { oid, blob: "absent" };
  }
  const [oid, blob] = git(root, "rev-parse", "HEAD", `HEAD:${path}`).trim().split(/\s+/);
  return { oid: oid!, blob: blob! };
};

export const blobAt = (root: string, oid: string, path: string): string =>
  git(root, "rev-parse", `${oid}:${path}`);

/** A GitHubSession over a scratch repo; `oids` is [base, c1, c2, …]. */
export const sessionFor = (root: string, oids: string[], state: ReviewState): GitHubSession => {
  const account = fakeAccount();
  const scope = createDisposerScope();
  const scopeDeps = createScopeDeps({ account, scope });
  const session: GitHubSession = {
    snapshotId: randomUUID(),
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: oids.slice(1).map((oid) => ({ oid, messageHeadline: oid.slice(0, 7) })),
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: oids[0]!,
    head: oids.at(-1)!,
    state,
    ledger: testLedger(state),
    dir: root,
    owner: { scope, account },
    account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      account,
      scope,
      scopeDeps,
    },
  };
  session.ledger.replace(session);
  return session;
};

/** The deps a request for `ref` opens or rebuilds its session with, resolved now. */
export const boundOf = (server: Server, ref: PrRef): BoundDeps => {
  const hook = sessionIdentitiesOf(server);
  if (!hook) throw new Error("the server registers its session bindings");
  return hook.boundDepsOf(ref);
};

export const startPrServer = async (
  t: TestContext,
  opts: {
    repoDir: string;
    baseOid: string;
    headOid: string;
    commits: { oid: string; headline: string }[];
    totalCommits?: number;
    commitsEndCursor?: string;
    state?: Record<string, unknown>;
    /** Reuse an earlier server's state directory (a "push" restarts on a new head). */
    stateDirectory?: string;
    /** Reuse an earlier server's cache directory (for testing cache restarts). */
    cacheDirectory?: string;
    /** PR-level churn totals for the fake `gh` response; default 0/0/0/[]. */
    additions?: number;
    deletions?: number;
    changedFiles?: number;
    /** GitHub's `PullRequest.viewerCanUpdate` in the PR read; omitted, the field is absent. */
    viewerCanUpdate?: boolean;
    files?: { path: string; additions: number; deletions: number }[];
    /** The server's owner registry (budgets, clocks); its own by default. */
    owners?: PrOwners;
    /** Package insight service (fake or injected). */
    insight?: import("../../src/dependencies/insight.ts").InsightService;
    gh?: FakeGitHub;
    account?: Account;
    cloneRemoteUrl?: (repo: string) => string;
    sessionCache?: boolean;
    /** The server's OAuth device flow (its own over the real `fetch` by default). */
    deviceFlow?: DeviceFlowManager;
    /** The server's history downloads (none by default: every clone is eager). */
    deepen?: Deepener;
    /** Launch the server on PR 1 (`startServer({ initial })`): it pre-opens before listening. */
    launch?: boolean;
    /** Omit `options.identityChoices` so `startServer`'s own default `fileIdentityChoices` runs. */
    defaultIdentityChoices?: boolean;
    /** Wraps the remembered choices the server gets, inside the spy (e.g. a failing write). */
    wrapChoices?: (choices: IdentityChoices) => IdentityChoices;
    /** Wraps the persisted reach store the server gets, inside the spy. */
    wrapReach?: (reach: IdentityReachStore) => IdentityReachStore;
    /** Whether background reach refresh runs when >= 2 identities can act; defaults to `false` in `startPrServer`. */
    reachRefresh?: boolean;
    /** Runs after the PR state file is seeded in `stateDirectory`, before `startServer` boots. */
    beforeStart?: (stateDirectory: string) => void;
    /** Where the server reads its providers' capabilities from (the providers' own by default). */
    capabilities?: CapabilitySource;
    /** How long a proxied asset's fetch and body read may take in all. */
    assetTimeoutMs?: number;
    /** Local providers registered beside GitHub, with where their changes keep directories. */
    local?: Pick<StartServerOptions, "providers">;
    /** The AI features the server has and who answers them (none by default). */
    ai?: StartServerOptions["ai"];
  },
): Promise<{
  pr: string;
  stateDirectory: string;
  cacheDirectory: string;
  close: () => Promise<void>;
  refresh: (headOid: string, commits: { oid: string; headline: string }[]) => Promise<Response>;
  answerOpen: () => void;
  server: PurrServer;
  ref: PrRef;
  gh: FakeGitHub;
  /** Every use of the remembered identity choices, in order: `open`, `lookup`, `remember`, `forget`. */
  choicesCalls: string[];
  /** Every fs call naming `IDENTITY_CHOICES_FILE` through the injected `JsonFileSystem`. */
  choicesFsCalls: string[];
  /** Every use of the persisted identity reach store, in order (`open` and each store method). */
  reachCalls: string[];
  /** Every fs call naming `IDENTITY_REACH_FILE` through the injected `JsonFileSystem`. */
  reachFsCalls: string[];
  /** The server's address: `http://127.0.0.1:<port>`. */
  base: string;
}> => {
  // Push the base branch and the PR head ref for real: the session build's
  // `fetchPullRequestFull` fetches both from `origin` before any diff runs.
  git(opts.repoDir, "push", "-qf", "origin", `${opts.baseOid}:refs/heads/main`);
  git(opts.repoDir, "push", "-qf", "origin", `${opts.headOid}:refs/pull/1/head`);

  const stateDirectory = opts.stateDirectory ?? join(tmpDir(t, "purr-prserver-"), "state");
  const cacheDirectory =
    opts.cacheDirectory ??
    process.env.PURR_CACHE_DIR ??
    join(tmpDir(t, "purr-prserver-cache-"), "cache");
  const prev = process.env.PURR_STATE_DIR;
  const prevCache = process.env.PURR_CACHE_DIR;
  process.env.PURR_STATE_DIR = stateDirectory;
  process.env.PURR_CACHE_DIR = cacheDirectory;
  resetConnectivity();
  resetViewedSync();
  const host = opts.account ? opts.account.host().host : "github.com";
  if (!opts.stateDirectory) {
    // A caller's state.repoPath overrides repoDir.
    const stateExtra: Record<string, unknown> = {
      collapsed: [],
      notes: [],
      marks: [],
      repoPath: opts.repoDir,
      ...opts.state,
    };
    writeStateFile(storageRoot("state", host), "octo/smoke", 1, stateExtra);
  }
  let server: PurrServer;
  let closed: Promise<void> | null = null;
  const close = (): Promise<void> =>
    (closed ??= new Promise<void>((resolve) => server.close(() => resolve())));
  t.after(async () => {
    await close();
    resetViewedSync();
    resetConnectivity();
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
    if (prevCache === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = prevCache;
  });
  const gh = opts.gh ?? fakeGitHub(t);
  /** Answers one session build's gh calls for a PR at `headOid`. */
  const answerBuild = (
    headOid: string,
    commits: { oid: string; headline: string }[],
    byRule = false,
  ): void => {
    // With two or more stored identities each token's own user answers, every time (another
    // login would be a rename); with one, "author" once, as the single-identity guards record.
    const stored = gh.account.identities();
    if (stored.length >= 2) {
      for (const { userId, login } of stored) {
        gh.respondAlways(
          "viewer { id login }",
          JSON.stringify({ data: { viewer: { id: userId, login } } }),
          { as: login },
        );
      }
    } else {
      gh.respondWhen(
        "viewer { id login }",
        JSON.stringify({
          data: {
            viewer: { login: "author" },
            repository: { pullRequest: { reviews: { nodes: [] } } },
          },
        }),
      );
    }
    const statusPayload = rawPrResponse({
      id: "PR_smoke1",
      number: 1,
      headRefOid: opts.headOid,
      updatedAt: "2026-09-01T00:09:00Z",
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
    gh.respondWhen("PurrPullRequestStatus", statusPayload);
    gh.respondWhen("headRefOid,updatedAt", statusPayload);
    gh.respondAlways(
      "node(id:",
      JSON.stringify({
        data: {
          node: {
            number: 1,
            repository: { nameWithOwner: "octo/smoke" },
          },
        },
      }),
    );
    const answer = (payload: string): void => {
      gh.respondWhen("PurrPullRequest", payload);
      if (byRule) {
        gh.respondWhen("--json id,number,title", payload);
      } else {
        gh.respond(payload);
      }
    };
    answer(
      rawPrResponse({
        id: "PR_smoke1",
        number: 1,
        title: "PR 1",
        body: "",
        url: "https://github.com/octo/smoke/pull/1",
        author: { login: "author" },
        baseRefName: "main",
        headRefName: "feature",
        headRefOid: headOid,
        isDraft: false,
        state: "OPEN",
        additions: opts.additions ?? 0,
        deletions: opts.deletions ?? 0,
        changedFiles: opts.changedFiles ?? 0,
        ...(opts.viewerCanUpdate !== undefined ? { viewerCanUpdate: opts.viewerCanUpdate } : {}),
        commits: commits.map((c, i) => ({
          oid: c.oid,
          messageHeadline: c.headline,
          authoredDate: `2026-09-01T00:0${i}:00Z`,
          committedDate: `2026-09-01T00:0${i}:00Z`,
          authors: [{ login: "author" }],
        })),
        ...(opts.totalCommits !== undefined ? { totalCommits: opts.totalCommits } : {}),
        ...(opts.commitsEndCursor !== undefined ? { commitsEndCursor: opts.commitsEndCursor } : {}),
        files: opts.files ?? [],
        reviewDecision: null,
        statusCheckRollup: [],
        reviewRequests: [],
        latestReviews: [],
        assignees: [],
        updatedAt: "2026-09-01T00:09:00Z",
      }),
    );
  };
  // The server's remembered choices: the real file, at the path the server would use,
  // through both a factory spy (`choicesCalls`) and a wiring-independent fs spy (`choicesFsCalls`).
  const choicesCalls: string[] = [];
  const choicesFsCalls: string[] = [];
  const reachCalls: string[] = [];
  const reachFsCalls: string[] = [];
  const choicesFile = join(storageRoot("state", host), IDENTITY_CHOICES_FILE);
  const reachFile = join(storageRoot("state", host), IDENTITY_REACH_FILE);
  const jsonFs: JsonFileSystem = {
    statSync: (path, options) => {
      if (namesChoices(path)) choicesFsCalls.push("stat");
      if (namesReach(path)) reachFsCalls.push("stat");
      return statSync(path, options);
    },
    readFileSync: (path, encoding) => {
      if (namesChoices(path)) choicesFsCalls.push("read");
      if (namesReach(path)) reachFsCalls.push("read");
      return readFileSync(path, encoding);
    },
    mkdirSync: (path, options) => {
      if (namesChoices(path)) choicesFsCalls.push("mkdir");
      if (namesReach(path)) reachFsCalls.push("mkdir");
      return mkdirSync(path, options);
    },
    writeFileSync: (path, data, options) => {
      if (namesChoices(path)) choicesFsCalls.push("write");
      if (namesReach(path)) reachFsCalls.push("write");
      writeFileSync(path, data, options);
    },
    renameSync: (oldPath, newPath) => {
      if (namesChoices(oldPath, newPath)) choicesFsCalls.push("rename");
      if (namesReach(oldPath, newPath)) reachFsCalls.push("rename");
      renameSync(oldPath, newPath);
    },
    rmSync: (path, options) => {
      if (namesChoices(path)) choicesFsCalls.push("rm");
      if (namesReach(path)) reachFsCalls.push("rm");
      rmSync(path, options);
    },
  };
  const identityChoices = (): IdentityChoices => {
    choicesCalls.push("open");
    const onDisk = fileIdentityChoices(choicesFile, { fs: jsonFs });
    const choices = opts.wrapChoices ? opts.wrapChoices(onDisk) : onDisk;
    return {
      lookup: (...args) => {
        choicesCalls.push("lookup");
        return choices.lookup(...args);
      },
      remember: (...args) => {
        choicesCalls.push("remember");
        return choices.remember(...args);
      },
      forget: (...args) => {
        choicesCalls.push("forget");
        return choices.forget(...args);
      },
    };
  };
  const identityReach = (): IdentityReachStore => {
    reachCalls.push("open");
    const onDisk = fileIdentityReach(reachFile, { fs: jsonFs });
    const reach = opts.wrapReach ? opts.wrapReach(onDisk) : onDisk;
    return {
      get: (...args) => {
        reachCalls.push("get");
        return reach.get(...args);
      },
      teamsOf: (...args) => {
        reachCalls.push("teamsOf");
        return reach.teamsOf(...args);
      },
      repoReach: (...args) => {
        reachCalls.push("repoReach");
        return reach.repoReach(...args);
      },
      ownerReach: (...args) => {
        reachCalls.push("ownerReach");
        return reach.ownerReach(...args);
      },
      pastInvolvementOf: (...args) => {
        reachCalls.push("pastInvolvementOf");
        return reach.pastInvolvementOf(...args);
      },
      hasSeenOwner: (...args) => {
        reachCalls.push("hasSeenOwner");
        return reach.hasSeenOwner(...args);
      },
      hasFreshNotVisibleRepo: (...args) => {
        reachCalls.push("hasFreshNotVisibleRepo");
        return reach.hasFreshNotVisibleRepo(...args);
      },
      setRefreshed: (...args) => {
        reachCalls.push("setRefreshed");
        return reach.setRefreshed(...args);
      },
      noteRepoVisible: (...args) => {
        reachCalls.push("noteRepoVisible");
        return reach.noteRepoVisible(...args);
      },
      noteRepoNotVisible: (...args) => {
        reachCalls.push("noteRepoNotVisible");
        return reach.noteRepoNotVisible(...args);
      },
      noteNeedsAuthorising: (...args) => {
        reachCalls.push("noteNeedsAuthorising");
        return reach.noteNeedsAuthorising(...args);
      },
      noteOwnerChecked: (...args) => {
        reachCalls.push("noteOwnerChecked");
        return reach.noteOwnerChecked(...args);
      },
      setRepoInvolvement: (...args) => {
        reachCalls.push("setRepoInvolvement");
        return reach.setRepoInvolvement(...args);
      },
      removeIdentity: (...args) => {
        reachCalls.push("removeIdentity");
        return reach.removeIdentity(...args);
      },
    };
  };
  opts.beforeStart?.(stateDirectory);
  // A launch pre-opens PR 1 before the server listens, so its build is answered first.
  if (opts.launch) answerBuild(opts.headOid, opts.commits);
  server = await startServer({
    initial: opts.launch ? { owner: "octo", repo: "smoke", number: 1 } : null,
    port: 0,
    open: false,
    github:
      opts.account && opts.account !== gh.github.account ? githubFor(gh, opts.account) : gh.github,
    connectivity: gh.connectivity,
    ...(opts.account ? { account: opts.account } : {}),
    ...(!opts.account || opts.account === gh.account ? { identities: gh.identities } : {}),
    ...(opts.owners ? { owners: opts.owners } : {}),
    ...(opts.insight ? { dependencyInsight: opts.insight } : {}),
    ...(opts.cloneRemoteUrl ? { cloneRemoteUrl: opts.cloneRemoteUrl } : {}),
    ...(opts.sessionCache !== undefined ? { sessionCache: opts.sessionCache } : {}),
    ...(opts.deviceFlow ? { deviceFlow: opts.deviceFlow } : {}),
    ...(opts.deepen ? { deepen: opts.deepen } : {}),
    ...(opts.assetTimeoutMs !== undefined && { assetTimeoutMs: opts.assetTimeoutMs }),
    ...(opts.defaultIdentityChoices ? {} : { identityChoices }),
    identityReach,
    reachRefresh: opts.reachRefresh ?? false,
    jsonFs,
    ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
    ...opts.local,
    ...(opts.ai ? { ai: opts.ai } : {}),
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  if (!opts.launch) answerBuild(opts.headOid, opts.commits);
  lastPrServerAccount = gh.account;
  t.after(() => {
    lastPrServerAccount = null;
  });
  // The PR's routes, named by its locator on the served host, as the client names them.
  const servedHost = (opts.account ?? gh.account).host().host;
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({
    locator: builtLocator(servedHost, { owner: "octo", repo: "smoke", number: 1 }),
  })}`;
  /**
   * A push the running server learns of by Refresh: the PR head moves to
   * `headOid` in the same process, so what the server keeps in memory (the
   * Undo stack) stays.
   */
  const refresh = async (
    headOid: string,
    commits: { oid: string; headline: string }[],
  ): Promise<Response> => {
    git(opts.repoDir, "push", "-qf", "origin", `${headOid}:refs/pull/1/head`);
    answerBuild(headOid, commits, true);
    const res = await fetch(`${pr}/refresh`, { method: "POST" });
    if (!res.ok) throw new Error(`refresh failed: ${res.status} ${await res.text()}`);
    return res;
  };
  /** Answers one more session build of the PR as it stands (a reopen after a release). */
  const answerOpen = (): void => answerBuild(opts.headOid, opts.commits, true);
  return {
    pr,
    close,
    refresh,
    answerOpen,
    server,
    stateDirectory,
    cacheDirectory,
    ref: { owner: "octo", repo: "smoke", number: 1 },
    gh,
    choicesCalls,
    choicesFsCalls,
    reachCalls,
    reachFsCalls,
    base,
  };
};

/**
 * The URL of another PR in the same repo as `prUrl` (a `startPrServer` `pr`, named by locator):
 * the locator's number is its last part (`…%23<n>`).
 */
export const siblingPrUrl = (prUrl: string, number: number): string => {
  const sibling = prUrl.replace(/%23\d+$/, `%23${number}`);
  if (sibling === prUrl && !prUrl.endsWith(`%23${number}`)) {
    throw new Error(`not a locator-named PR URL: ${prUrl}`);
  }
  return sibling;
};

export let lastPrServerAccount: Account | null = null;

/**
 * Posts JSON to a write route, adding `mode: "shown"` when the body has no `mode`.
 */
export const postJson = (
  url: string,
  body: Record<string, unknown>,
  init?: RequestInit,
): Promise<Response> => {
  const payload = !("mode" in body) ? { ...body, mode: "shown" } : body;
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type") && !headers.has("content-type")) {
    headers.set("Content-Type", "application/json");
  }
  if (lastPrServerAccount && !headers.has("x-purr-account") && !headers.has("X-Purr-Account")) {
    headers.set("X-Purr-Account", lastPrServerAccount.revision());
  }
  return fetch(url, {
    method: "POST",
    ...init,
    headers,
    body: JSON.stringify(payload),
  });
};
