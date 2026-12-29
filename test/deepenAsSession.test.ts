// History downloads go as the PR's identity (PR 4a, spec §8.3): a deepen started for an open
// session fetches through that session's client, and the clone route's deepen uses the client
// of an open session of that repo, or the default's when none is open.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { prApiPath, type ClonePayload } from "@purr/api-types";
import { createDeepener, type Deepener, type StepHandle } from "../src/deepen.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import type { GitHub } from "../src/github.ts";
import { createFetchQueue } from "../src/fetchQueue.ts";
import { createDisposerScope } from "../src/cache.ts";
import { cloneDirFor } from "../src/cloneLayout.ts";
import { sessionIdentitiesOf, startServer } from "../src/server.ts";
import { savePolicy } from "../src/storage.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { withEnv } from "./helpers/env.ts";
import { addSecondPr, initEmptyClone, makeScratchRemote, prJson } from "./helpers/scratchRemote.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import {
  answerBuildAs,
  asHubot,
  eventually,
  hubot,
  queryOf,
  readyPr2,
  ref2,
  startWith,
} from "./helpers/multiAccountServer.ts";

const shallowPayload = (repo: string): ClonePayload => ({
  repo,
  state: "deepening",
  progress: null,
  error: null,
  failure: null,
  remoteBytes: null,
  finishing: false,
  updatedAt: null,
  bytes: 0,
});

/** A `Deepener` that records the client each `ensure` names, and starts nothing. */
const recordingDeepener = (): { deepen: Deepener; started: (GitHub | undefined)[] } => {
  const started: (GitHub | undefined)[] = [];
  const deepen: Deepener = {
    ensure: async (_dir, repo, options) => {
      started.push(options?.github);
      return shallowPayload(repo);
    },
    state: async (_dir, repo) => shallowPayload(repo),
    cancel: async (_dir, repo) => shallowPayload(repo),
    activeDirs: () => new Set(),
    finishing: () => false,
    stopAll: () => {},
    release: () => {},
    onComplete: () => () => {},
  };
  return { deepen, started };
};

/** A server with octocat (default) and hubot stored, PR 2 open as hubot. */
const startWithPr2AsHubot = async (t: TestContext, prefix: string) => {
  const recorder = recordingDeepener();
  const s = await startWith(t, prefix, { others: [hubot] }, { deepen: () => recorder.deepen });
  readyPr2(s.root, s.head.oid);
  await s.hook.rebind(ref2, asHubot);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  const opened = await fetch(`${s.pr2}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());
  return { ...s, ...recorder, hubotCtx };
};

void test("the after-open deepen of a shallow open fetches as the session's identity", async (t) => {
  const root = tmpDir(t, "purr-deepen-after-open-");
  mkdirSync(join(root, "cache", "repos"), { recursive: true });
  withEnv(t, {
    PURR_STATE_DIR: join(root, "state"),
    PURR_CACHE_DIR: join(root, "cache"),
    PURR_HISTORY: undefined,
  });
  resetConnectivity();
  t.after(() => resetConnectivity());
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 30, prCommits: 3 });
  savePolicy({ idleDays: 30, maxBytes: 0, history: "after-open" });
  const gh = fakeGitHub(t, { defaultDeny: true, others: [hubot] });
  const recorder = recordingDeepener();
  const server = await startServer({
    initial: null,
    port: 0,
    deepen: recorder.deepen,
    cloneRemoteUrl: () => fixture.originDir,
    github: gh.github,
    connectivity: gh.connectivity,
    identities: gh.identities,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const hook = sessionIdentitiesOf(server);
  assert.ok(hook);
  const ref = { owner: fixture.owner, repo: fixture.repo, number: fixture.number };
  await hook.rebind(ref, asHubot);
  const hubotCtx = gh.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  gh.respondWhen("query PurrPullRequest(", prJson(fixture), { as: hubot.login });
  gh.respondWhen(
    "compare/",
    JSON.stringify({ merge_base_commit: { sha: fixture.mergeBase }, files: [] }),
    { as: hubot.login },
  );

  const host = gh.account.host().host;
  const pr = `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator(host, ref) })}`;
  const opened = await fetch(`${pr}/session`, {
    headers: { "X-Purr-Identity": builtIdentityKey(host, hubot.userId) },
  });
  assert.equal(opened.status, 200, await opened.clone().text());
  await eventually(() => recorder.started.length > 0, "the after-open deepen started");
  assert.deepEqual(recorder.started, [hubotCtx.github]);
});

void test("a deepen for an open PR fetches as its session's identity", async (t) => {
  const s = await startWithPr2AsHubot(t, "purr-deepen-as-session-");
  // purr's own bare clone of octo/smoke in the cache, which `POST …/deepen` acts on.
  const dir = cloneDirFor({ host: "github.com", owner: "octo", repo: "smoke" });
  mkdirSync(dirname(dir), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", dir]);

  const res = await fetch(
    `${new URL(s.pr2).origin}/api/hosts/github.com/repos/octo/smoke/clone/deepen`,
    {
      method: "POST",
    },
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(s.started.length, 1);
  assert.equal(s.started[0], s.hubotCtx.github, "the open session's identity downloads");
});

void test("the clone route's deepen uses the default's client when no session of the repo is open", async (t) => {
  const recorder = recordingDeepener();
  const s = await startWith(
    t,
    "purr-deepen-as-default-",
    { others: [hubot] },
    {
      deepen: () => recorder.deepen,
    },
  );
  const dir = cloneDirFor({ host: "github.com", owner: "octo", repo: "smoke" });
  mkdirSync(dirname(dir), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", dir]);

  const res = await fetch(
    `${new URL(s.pr).origin}/api/hosts/github.com/repos/octo/smoke/clone/deepen`,
    {
      method: "POST",
    },
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(recorder.started, [s.gh.github]);
  assert.equal(s.identities.live().length, 1, "no other identity's context is built");
});

void test("an on-demand deepen started by a blame read fetches as the session's identity", async (t) => {
  const previous = process.env.PURR_HISTORY;
  process.env.PURR_HISTORY = "on-demand";
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_HISTORY;
    else process.env.PURR_HISTORY = previous;
  });
  const s = await startWithPr2AsHubot(t, "purr-deepen-on-demand-as-session-");
  // The session reviews purr's own shallow clone (as a managed clone opened shallow would).
  const session = s.sessions.peek(ref2);
  assert.ok(session);
  session.clone = { managed: true, history: "shallow" };

  const res = await fetch(`${s.pr2}/blame?path=file.txt&from=1&to=1`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(s.started.length, 1);
  assert.equal(s.started[0], s.hubotCtx.github);
});

void test("a deepen job reads and fetches through the client its ensure named", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  const hubotCtx = gh.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  // The step fetches from GitHub over https, with a token.
  const dir = `${tmpDir(t, "purr-deepen-job-client-")}/clone.git`;
  initEmptyClone(dir, "octo/smoke");
  const tokens: (string | undefined)[] = [];
  const deepener = createDeepener({
    github: gh.github,
    scope: createDisposerScope(),
    queue: createFetchQueue(),
    isShallow: () => true,
    commitsLocal: () => 0,
    shallowRoots: () => new Set(),
    sizeOf: () => 0,
    // The step is "cancelled" at once: the job stops shallow after one fetch attempt.
    spawn: (_args, _onStderr, options): StepHandle => {
      tokens.push(options?.env?.PURR_GIT_TOKEN);
      return {
        done: Promise.resolve({ status: null, signal: "SIGTERM", stderr: "" }),
        kill: () => {},
      };
    },
  });
  t.after(() => deepener.stopAll());

  const started = await deepener.ensure(dir, "octo/smoke", { github: hubotCtx.github });
  assert.equal(started.state, "deepening");
  await eventually(() => tokens.length === 1, "the first step");
  assert.deepEqual(tokens, ["token_hubot"], "the step fetches with hubot's token");
  await gh.idle();
  const scaleReads = gh
    .requests()
    .filter((r) => queryOf(r).includes("diskUsage"))
    .map((r) => r.login);
  assert.deepEqual(scaleReads, [hubot.login], "the repo's size is asked as hubot");
});

void test("a removed identity's deepen job is released, and the next deepen reclaims the clone", async (t) => {
  const tokens: (string | undefined)[] = [];
  const s = await startWith(
    t,
    "purr-deepen-released-",
    { others: [hubot] },
    {
      deepen: (gh) =>
        createDeepener({
          github: gh.github,
          scope: createDisposerScope(),
          queue: createFetchQueue(),
          isShallow: () => true,
          commitsLocal: () => 0,
          shallowRoots: () => new Set(),
          sizeOf: () => 0,
          // A step runs until it is killed.
          spawn: (_args, _onStderr, options): StepHandle => {
            tokens.push(options?.env?.PURR_GIT_TOKEN);
            const ended = Promise.withResolvers<{
              status: number | null;
              signal: string | null;
              stderr: string;
            }>();
            return {
              done: ended.promise,
              kill: () => ended.resolve({ status: null, signal: "SIGTERM", stderr: "" }),
            };
          },
        }),
    },
  );
  readyPr2(s.root, s.head.oid);
  await s.hook.rebind(ref2, asHubot);
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  assert.equal((await fetch(`${s.pr2}/session`)).status, 200);
  const dir = cloneDirFor({ host: "github.com", owner: "octo", repo: "smoke" });
  mkdirSync(dirname(dir), { recursive: true });
  initEmptyClone(dir, "octo/smoke");
  const clonePath = `${new URL(s.pr2).origin}/api/hosts/github.com/repos/octo/smoke/clone`;

  // hubot's token is refused: the job started for its session waits for it to be writable.
  const lease = await hubotCtx.account.lease();
  await hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.equal(hubotCtx.account.canWrite(), false);
  const started = await fetch(`${clonePath}/deepen`, { method: "POST" });
  assert.equal((await started.json()).state, "deepening");

  // hubot is removed: its context retires, and with it the job it was running.
  await s.gh.account.removeIdentity(hubot.userId);
  await eventually(() => !s.identities.isLive(hubotCtx), "hubot's context retires");
  const released = await fetch(clonePath);
  assert.equal((await released.json()).state, "shallow");

  // The next deepen (no session of the repo is open now) starts as the default.
  const again = await fetch(`${clonePath}/deepen`, { method: "POST" });
  assert.equal((await again.json()).state, "deepening");
  await eventually(() => tokens.length === 1, "the default's first step");
  assert.deepEqual(tokens, ["token_octocat"]);
});

void test("the clone route's deepen prefers an identity of the repo that can write now", async (t) => {
  const s = await startWithPr2AsHubot(t, "purr-deepen-writable-");
  // PR 1 open as octocat after PR 2; hubot's token is then refused.
  s.answerOpen();
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());
  const lease = await s.hubotCtx.account.lease();
  await s.hubotCtx.account.reportUnauthorized(lease, fingerprint("token_hubot"));
  assert.equal(s.hubotCtx.account.canWrite(), false);
  const dir = cloneDirFor({ host: "github.com", owner: "octo", repo: "smoke" });
  mkdirSync(dirname(dir), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", dir]);

  const res = await fetch(
    `${new URL(s.pr).origin}/api/hosts/github.com/repos/octo/smoke/clone/deepen`,
    {
      method: "POST",
    },
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(s.started, [s.gh.github], "octocat can write; hubot would wait");
});

void test("the clone route's deepen uses a live identity serving a PR of the repo with no session open", async (t) => {
  const s = await startWithPr2AsHubot(t, "purr-deepen-served-");
  // PR 2's session leaves memory; hubot still serves it.
  s.sessions.drop(ref2);
  assert.equal(s.sessions.peek(ref2), undefined);
  const dir = cloneDirFor({ host: "github.com", owner: "octo", repo: "smoke" });
  mkdirSync(dirname(dir), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", dir]);

  const res = await fetch(
    `${new URL(s.pr2).origin}/api/hosts/github.com/repos/octo/smoke/clone/deepen`,
    {
      method: "POST",
    },
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(s.started, [s.hubotCtx.github]);
});

void test("a PR's scoped repo read downloads history as its binding, not another PR's identity", async (t) => {
  const root = tmpDir(t, "purr-deepen-scoped-repo-");
  mkdirSync(join(root, "cache", "repos"), { recursive: true });
  withEnv(t, {
    PURR_STATE_DIR: join(root, "state"),
    PURR_CACHE_DIR: join(root, "cache"),
    PURR_HISTORY: undefined,
  });
  resetConnectivity();
  t.after(() => resetConnectivity());
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 30, prCommits: 3 });
  const second = addSecondPr(fixture, 2);
  savePolicy({ idleDays: 30, maxBytes: 0, history: "on-demand" });
  const gh = fakeGitHub(t, { defaultDeny: true, others: [hubot] });
  const recorder = recordingDeepener();
  const server = await startServer({
    initial: null,
    port: 0,
    deepen: recorder.deepen,
    cloneRemoteUrl: () => fixture.originDir,
    github: gh.github,
    connectivity: gh.connectivity,
    identities: gh.identities,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const hook = sessionIdentitiesOf(server);
  assert.ok(hook);
  const origin = `http://127.0.0.1:${address.port}`;
  /** PR `number` of the fixture's repository, by its locator route. */
  const prAt = (number: number): string =>
    `${origin}${prApiPath({ locator: builtLocator("github.com", { owner: fixture.owner, repo: fixture.repo, number }) })}`;
  const compare = JSON.stringify({ merge_base_commit: { sha: fixture.mergeBase }, files: [] });
  // PR 1 open as the default identity (octocat), which a global read would download as.
  gh.respondWhen("query PurrPullRequest(", prJson(fixture), { as: "octocat" });
  gh.respondWhen("compare/", compare, { as: "octocat" });
  const first = await fetch(`${prAt(fixture.number)}/session`);
  assert.equal(first.status, 200, await first.clone().text());
  // PR 2, of the same repository, bound to and open as hubot.
  const pr2 = { owner: fixture.owner, repo: fixture.repo, number: 2 };
  await hook.rebind(pr2, asHubot);
  const hubotCtx = gh.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  gh.respondWhen(
    "query PurrPullRequest(",
    prJson(fixture, {
      number: 2,
      headRefOid: second.headOid,
      commits: second.prCommits.map((oid) => ({ oid })),
    }),
    { as: hubot.login },
  );
  gh.respondWhen("compare/", compare, { as: hubot.login });
  const opened = await fetch(`${prAt(2)}/session`, {
    headers: { "X-Purr-Identity": builtIdentityKey("github.com", hubot.userId) },
  });
  assert.equal(opened.status, 200, await opened.clone().text());
  assert.deepEqual(recorder.started, [], "nothing downloads until something needs it");

  const read = await fetch(
    `${prAt(2)}/repo/${fixture.owner}/${fixture.repo}/blame?path=h.txt&rev=${second.headOid}&from=1&to=1`,
  );
  assert.equal(read.status, 200, await read.clone().text());
  assert.deepEqual(recorder.started, [hubotCtx.github], "the PR's own binding downloads");
});
