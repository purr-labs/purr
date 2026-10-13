// Reusable harness for tests that drive a PR-scoped route against a REAL
// server (`startServer`): a local `origin` + clone standing in for GitHub, a
// fake `gh` answering the PR's REST/GraphQL shape, and a seeded state file
// pointing at the clone. Extracted from `marks.test.ts`'s batch-route test,
// which several other `*Route.test.ts` files duplicate the shape of.

import type { TestContext } from "node:test";
import type { Server } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpDir } from "./tmp.ts";
import { fakeGitHub, type FakeGitHub } from "./fakeGitHub.ts";
import { writeStateFile } from "./stateFile.ts";
import { startServer } from "../../src/server.ts";
import { resetForTests as resetConnectivity } from "../../src/connectivity.ts";
import { resetForTests as resetViewedSync } from "../../src/viewedSync.ts";
import type { Session } from "../../src/review.ts";
import type { ReviewState } from "../../src/state.ts";
import type { PrOwners } from "../../src/prOwners.ts";
import type { PrRef } from "../../src/sessions.ts";
import { testLedger } from "./ledger.ts";
import { builderGitInit, builderGitQuiet } from "./fixtureGit.ts";

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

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

/** A Session over a scratch repo; `oids` is [base, c1, c2, …]. */
export const sessionFor = (root: string, oids: string[], state: ReviewState): Session => {
  const session: Session = {
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    pr: {
      id: "pr_1",
      number: 1,
      commits: oids.slice(1).map((oid) => ({ oid, messageHeadline: oid.slice(0, 7) })),
    } as unknown as Session["pr"],
    base: oids[0]!,
    head: oids.at(-1)!,
    state,
    ledger: testLedger(state),
    dir: root,
  };
  session.ledger.replace(session);
  return session;
};

export const startPrServer = async (
  t: TestContext,
  opts: {
    repoDir: string;
    baseOid: string;
    headOid: string;
    commits: { oid: string; headline: string }[];
    state?: Record<string, unknown>;
    /** Reuse an earlier server's state directory (a "push" restarts on a new head). */
    stateDirectory?: string;
    /** PR-level churn totals for the fake `gh` response; default 0/0/0/[]. */
    additions?: number;
    deletions?: number;
    changedFiles?: number;
    files?: { path: string; additions: number; deletions: number }[];
    /** The server's owner registry (budgets, clocks); its own by default. */
    owners?: PrOwners;
    /** Package insight service (fake or injected). */
    insight?: import("../../src/dependencies/insight.ts").InsightService;
  },
): Promise<{
  pr: string;
  stateDirectory: string;
  close: () => Promise<void>;
  refresh: (headOid: string, commits: { oid: string; headline: string }[]) => Promise<Response>;
  answerOpen: () => void;
  server: Server;
  ref: PrRef;
  gh: FakeGitHub;
}> => {
  // Push the base branch and the PR head ref for real: the session build's
  // `fetchPullRequestFull` fetches both from `origin` before any diff runs.
  git(opts.repoDir, "push", "-qf", "origin", `${opts.baseOid}:refs/heads/main`);
  git(opts.repoDir, "push", "-qf", "origin", `${opts.headOid}:refs/pull/1/head`);

  const stateDirectory = opts.stateDirectory ?? join(tmpDir(t, "purr-prserver-"), "state");
  const cacheDirectory =
    process.env.PURR_CACHE_DIR ?? join(tmpDir(t, "purr-prserver-cache-"), "cache");
  const prev = process.env.PURR_STATE_DIR;
  const prevCache = process.env.PURR_CACHE_DIR;
  process.env.PURR_STATE_DIR = stateDirectory;
  process.env.PURR_CACHE_DIR = cacheDirectory;
  resetConnectivity();
  resetViewedSync();
  if (!opts.stateDirectory) {
    // A caller's state.repoPath overrides repoDir.
    const stateExtra: Record<string, unknown> = {
      collapsed: [],
      notes: [],
      marks: [],
      repoPath: opts.repoDir,
      ...opts.state,
    };
    writeStateFile(stateDirectory, "octo/smoke", 1, stateExtra);
  }
  let server: Server;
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
  const gh = fakeGitHub(t);
  server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    ...(opts.owners ? { owners: opts.owners } : {}),
    ...(opts.insight ? { dependencyInsight: opts.insight } : {}),
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  /** Answers one session build's gh calls for a PR at `headOid`. */
  const answerBuild = (
    headOid: string,
    commits: { oid: string; headline: string }[],
    byRule = false,
  ): void => {
    gh.respondWhen(
      "viewer",
      JSON.stringify({
        data: {
          viewer: { login: "author" },
          repository: { pullRequest: { reviews: { nodes: [] } } },
        },
      }),
    );
    gh.respondWhen(
      "headRefOid,updatedAt",
      JSON.stringify({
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
      }),
    );
    const answer = (payload: string): void =>
      byRule ? gh.respondWhen("--json id,number,title", payload) : gh.respond(payload);
    answer(
      JSON.stringify({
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
        commits: commits.map((c, i) => ({
          oid: c.oid,
          messageHeadline: c.headline,
          authoredDate: `2026-09-01T00:0${i}:00Z`,
          committedDate: `2026-09-01T00:0${i}:00Z`,
          authors: [{ login: "author" }],
        })),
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
  answerBuild(opts.headOid, opts.commits);
  const pr = `http://127.0.0.1:${address.port}/api/pr/octo/smoke/1`;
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
    stateDirectory,
    close,
    refresh,
    answerOpen,
    server,
    ref: { owner: "octo", repo: "smoke", number: 1 },
    gh,
  };
};

/**
 * Posts JSON to a write route, adding `mode: "shown"` when the body has no `mode`.
 */
export const postJson = (
  url: string,
  body: Record<string, unknown>,
  init?: RequestInit,
): Promise<Response> => {
  const payload = !("mode" in body) ? { ...body, mode: "shown" } : body;
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...init,
    body: JSON.stringify(payload),
  });
};
