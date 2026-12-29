// The web launch as `purr` and the desktop app run it (`launchWeb`), over fake GitHubs whose PR
// `octo/smoke#1` opens from a scratch clone.

import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { join } from "node:path";

import { storageRoot } from "../../src/hostStorage.ts";
import { launchWeb, type LaunchedWeb, type LaunchWebOptions } from "../../src/launch.ts";
import { withEnv } from "./env.ts";
import { fakeGitHub, type FakeGitHub, type FakeGitHubOptions } from "./fakeGitHub.ts";
import { answerReviews, prReadAnswer, statusAnswer } from "./multiAccountServer.ts";
import { commitFile, initRepo } from "./prServer.ts";
import { writeStateFile } from "./stateFile.ts";
import { tmpDir } from "./tmp.ts";

/** A state directory and a cache of the test's own, used by every server it starts. */
export const ownDirectories = (t: TestContext): string => {
  const root = tmpDir(t, "purr-launch-");
  const stateDirectory = join(root, "state");
  withEnv(t, { PURR_STATE_DIR: stateDirectory, PURR_CACHE_DIR: join(root, "cache"), PURR_GC: "0" });
  return stateDirectory;
};

/** `octo/smoke#1` on a scratch origin, its clone known to the state in `stateDirectory`. */
export const seedPr1 = (
  t: TestContext,
  stateDirectory: string,
): { baseOid: string; headOid: string } => {
  const repoPath = initRepo(t, "purr-launch-repo-");
  const base = commitFile(repoPath, "file.txt", "line1\n", "base");
  const head = commitFile(repoPath, "file.txt", "line1\nline2\n", "head");
  const push = (oid: string, ref: string): void => {
    execFileSync("git", ["-C", repoPath, "push", "-qf", "origin", `${oid}:${ref}`]);
  };
  push(base.oid, "refs/heads/main");
  push(head.oid, "refs/pull/1/head");
  writeStateFile(stateDirectory, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath,
  });
  return { baseOid: base.oid, headOid: head.oid };
};

/** A GitHub that answers every read of PR 1, however often it is asked. */
export const githubWithPr1 = (
  t: TestContext,
  headOid: string,
  options?: FakeGitHubOptions,
): FakeGitHub => {
  const gh = fakeGitHub(t, options);
  answerReviews(gh);
  gh.respondAlways("PurrPullRequest", prReadAnswer(1, headOid));
  gh.respondAlways("PurrPullRequestStatus", statusAnswer(1, headOid));
  return gh;
};

/** `githubWithPr1` on `host`, its clone seeded there. */
export const hostWithPr1 = (
  t: TestContext,
  host: string,
  options?: FakeGitHubOptions,
): FakeGitHub => {
  const { headOid } = seedPr1(t, storageRoot("state", host));
  return githubWithPr1(t, headOid, { ...options, host });
};

/** An account whose check with GitHub stays unanswered until `settle`. */
export const heldAccount = (user = { userId: "U_octocat", login: "octocat" }) => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const options: FakeGitHubOptions = {
    fingerprintKnown: false,
    fetchViewer: async () => {
      asked.resolve();
      await answer.promise;
      return { id: user.userId, login: user.login };
    },
  };
  return { options, asked: asked.promise, settle: () => answer.resolve() };
};

/** `launchWeb`, closed with the test. */
export const launched = async (
  t: TestContext,
  options: Pick<LaunchWebOptions, "servers"> & Partial<LaunchWebOptions>,
): Promise<LaunchedWeb & { close: () => Promise<void> }> => {
  const web = await launchWeb({ asked: null, port: 0, ...options });
  let closed: Promise<void> | null = null;
  const close = (): Promise<void> =>
    (closed ??= new Promise((resolve) => {
      web.stopBackground();
      web.server.close(() => resolve());
      web.server.closeAllConnections();
    }));
  t.after(close);
  return { ...web, close };
};

/** What connecting to `port` answers: `connected`, or the error's code. */
export const connecting = (port: number): Promise<string> =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
  });
