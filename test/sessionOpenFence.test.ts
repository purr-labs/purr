// The open and rebuild fence (Review Focus 3): an open or rebuild is built as the identity
// its caller resolved, once, and installs only while that identity still serves the PR. A
// caller resolved before a binding moved is refused before it touches any entry.

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { CLIENT_PROTOCOL, CLIENT_PROTOCOL_HEADER } from "@purr/api-types";
import { AccountChangedError, type Account } from "../src/account/account.ts";
import { getOrCreateAppDispatch } from "../src/appDispatch.ts";
import type { DisposerScope } from "../src/cache.ts";
import { storageRoot } from "../src/hostStorage.ts";
import type { Ledger } from "../src/ledger.ts";
import type { GitHubSession } from "../src/review.ts";
import { createScopeDeps } from "../src/scopeResolver.ts";
import { identitiesOf, sessionIdentitiesOf, sessionsOf } from "../src/server.ts";
import { createSessionManager, type BoundDeps, type PrRef } from "../src/sessions.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { installGitBarrier } from "./helpers/gitBarrier.ts";
import { testOwners } from "./helpers/ledger.ts";
import {
  answerBuildAs,
  answerBuildReadsAs,
  answerReviews,
  asHubot,
  eventually,
  hubot,
  prReadAnswer,
  pullRequest,
  queryOf,
  ref2,
  startTwoIdentities,
} from "./helpers/multiAccountServer.ts";
import {
  commitFile,
  initRepo,
  requestReached,
  siblingPrUrl,
  startPrServer,
} from "./helpers/prServer.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** The session build's PR read (not its status, reviews or commits pages). */
const isPrRead = (request: FakeRecordedRequest): boolean =>
  /query PurrPullRequest\(/.test(queryOf(request));

const codeOf = async (response: Response): Promise<unknown> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const body = (await response.json()) as { code?: unknown };
  return body.code;
};

/** A server with PR 1 not opened yet, bound to the default identity (octocat). */
const start = async (t: TestContext, prefix: string, extra: { sessionCache?: boolean } = {}) => {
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
    // Its own session cache: the suite's shared one may hold another test's PR.
    ...(extra.sessionCache
      ? { sessionCache: true, cacheDirectory: join(tmpDir(t, `${prefix}cache-`), "cache") }
      : {}),
  });
  answerReviews(gh);
  const hook = sessionIdentitiesOf(started.server);
  const sessions = sessionsOf(started.server);
  const identities = identitiesOf(started.server);
  assert.ok(hook && sessions && identities, "the server registers its test hooks");
  return { ...started, root, base, head, hook, sessions, identities };
};

/**
 * Opens PR 1 (which takes the harness's own build answers) and readies PR 2 for a first
 * open: its head on the remote and its state file. Answers PR 2's URL.
 */
const readyPr2 = async (s: Awaited<ReturnType<typeof start>>): Promise<string> => {
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  execFileSync("git", ["-C", s.root, "push", "-qf", "origin", `${s.head.oid}:refs/pull/2/head`]);
  writeStateFile(storageRoot("state", "github.com"), "octo/smoke", 2, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: s.root,
  });
  return siblingPrUrl(s.pr, 2);
};

/** Answers one build of PR `number` as `login`, holding its PR read until released. */
const gateBuildAs = (gh: FakeGitHub, number: number, headOid: string, login: string) => {
  answerBuildReadsAs(gh, number, headOid, login);
  return gh.respondWhenGated("query PurrPullRequest(", prReadAnswer(number, headOid), {
    as: login,
  });
};

void test("an open builds as one identity", async (t) => {
  const { pr, gh, ref, hook } = await start(t, "purr-fence-one-");
  await hook.rebind(ref, asHubot);
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  await gh.idle();
  assert.ok(gh.requestsAs(hubot.login).some(isPrRead), "the PR read went as hubot");
  assert.deepEqual(
    gh
      .requests()
      .filter((r) => r.login !== hubot.login)
      .map(queryOf),
    [],
    "no request went as octocat",
  );
});

void test("an open that finishes after its PR was rebound is not installed", async (t) => {
  const s = await start(t, "purr-fence-open-");
  const pr2 = await readyPr2(s);
  const gate = gateBuildAs(s.gh, 2, s.head.oid, "octocat");
  const opening = fetch(`${pr2}/session`);
  await gate.reached();
  await s.hook.rebind(ref2, asHubot);
  gate.release();

  const refused = await opening;
  assert.equal(refused.status, 409);
  assert.equal(await codeOf(refused), "account-changed");
  assert.equal(s.sessions.peek(ref2), undefined, "octocat's build was not installed");

  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  const before = s.gh.requests().length;
  assert.equal((await fetch(`${pr2}/session`)).status, 200);
  const hubotAccount = s.identities.contextFor(asHubot).account;
  assert.equal(s.sessions.peek(ref2)?.account, hubotAccount, "the next open is hubot's");
  const reads = s.gh.requests().slice(before).filter(isPrRead);
  assert.ok(reads.length > 0, "the next open built the session");
  assert.deepEqual(
    reads.map((r) => r.login),
    reads.map(() => hubot.login),
    "the next open built as hubot",
  );
});

void test("an open superseded during its Viewed read adds no reviewed marks", async (t) => {
  const s = await start(t, "purr-fence-viewed-");
  const pr2 = await readyPr2(s);
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  // GitHub tells octocat that file.txt is Viewed; that answer is held.
  const viewed = s.gh.respondWhenGated(
    "viewerViewedState",
    pullRequest({
      files: {
        nodes: [{ path: "file.txt", viewerViewedState: "VIEWED" }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    }),
    { as: "octocat" },
  );
  const opening = fetch(`${pr2}/session`);
  await viewed.reached();
  await s.hook.rebind(ref2, asHubot);
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  assert.equal((await fetch(`${pr2}/session`)).status, 200);
  viewed.release();

  const refused = await opening;
  assert.equal(refused.status, 409);
  assert.equal(await codeOf(refused), "account-changed");
  await s.gh.idle();
  assert.deepEqual(
    s.sessions.peek(ref2)?.state.marks,
    [],
    "octocat's Viewed answer marked nothing in hubot's session",
  );
});

void test("legacy drafts migrate once, as the identity the PR is rebound to", async (t) => {
  const s = await start(t, "purr-fence-migrate-");
  const pr2 = await readyPr2(s);
  writeStateFile(storageRoot("state", "github.com"), "octo/smoke", 2, {
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: s.root,
    drafts: [{ id: "d1", path: "file.txt", line: 2, side: "RIGHT", body: "old draft" }],
  });
  const created = JSON.stringify({
    data: { addPullRequestReview: { pullRequestReview: { id: "PRR_1", body: "" } } },
  });
  s.gh.respondAlways("addPullRequestReview(", created);
  // Chosen for the tab, so its open may post the drafts.
  await s.hook.rebind(ref2, { userId: "U_octocat" });
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");
  // Octocat's migration looks for its pending review; that answer is held.
  const pending = s.gh.respondWhenGated(
    "reviews(states:[PENDING]",
    pullRequest({ reviews: { nodes: [] } }),
    { as: "octocat" },
  );
  const opening = fetch(`${pr2}/session`);
  await pending.reached();
  await s.hook.rebind(ref2, asHubot);
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  const second = fetch(`${pr2}/session`);
  pending.release();

  assert.equal((await second).status, 200);
  assert.equal((await opening).status, 409);
  await s.gh.idle();
  assert.deepEqual(
    s.gh
      .requests()
      .filter((r) => queryOf(r).includes("addPullRequestReview("))
      .map((r) => r.login),
    [hubot.login],
    "the drafts went up once, as hubot",
  );
});

void test("a restore from disk that finishes after a rebind is not installed", async (t) => {
  const s = await start(t, "purr-fence-restore-", { sessionCache: true });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.equal((await fetch(`${s.pr}/review`)).status, 200);
  await s.gh.idle();
  // Memory only: the next open restores the session from disk.
  s.sessions.drop(s.ref);

  // The restore checks the saved base commit is still in the clone; that answer is held.
  const held = installGitBarrier(t, `*"cat-file -e ${s.base.oid}^{commit}"*`);
  const before = s.gh.requests().length;
  const opening = fetch(`${s.pr}/session`);
  await held.captured();
  await s.hook.rebind(s.ref, asHubot);
  held.release();

  const refused = await opening;
  assert.equal(refused.status, 409);
  assert.equal(await codeOf(refused), "account-changed");
  assert.equal(s.sessions.peek(s.ref), undefined, "octocat's restore was not installed");
  assert.deepEqual(
    s.gh.requests().slice(before).filter(isPrRead),
    [],
    "no PR read: the session came from disk",
  );
});

void test("a rebuild that finishes after a rebind does not swap in", async (t) => {
  const s = await start(t, "purr-fence-rebuild-");
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();

  const gate = gateBuildAs(s.gh, 1, s.head.oid, "octocat");
  const refreshing = fetch(`${s.pr}/refresh`, { method: "POST" });
  await gate.reached();
  await s.hook.rebind(s.ref, asHubot);
  gate.release();

  const refused = await refreshing;
  assert.equal(refused.status, 409);
  assert.equal(await codeOf(refused), "account-changed");
  assert.equal(s.sessions.peek(s.ref), undefined, "octocat's rebuild did not swap in");
});

void test("a request resolved before a rebind does not evict the new identity's session", async (t) => {
  const s = await startTwoIdentities(t, "purr-fence-stale-");
  const served = s.sessions.peekEntry(ref2);
  assert.equal(served?.session.account, s.hubotCtx.account, "hubot's session is open");
  // What a request for PR 2 resolved before its rebind to hubot holds: the default's deps.
  const stale = s.hook.boundDepsOf(s.ref1);
  assert.equal(stale.account, s.gh.account);

  await assert.rejects(s.sessions.open(ref2, stale), AccountChangedError);
  assert.equal(s.sessions.peekEntry(ref2), served, "hubot's entry is the same object");
  await assert.rejects(s.sessions.rebuild(ref2, { bound: stale }), AccountChangedError);
  assert.equal(s.sessions.peekEntry(ref2), served, "hubot's entry is still the same object");
});

void test("a settled session of another account is dropped by a current open", async (t) => {
  const s = await startTwoIdentities(t, "purr-fence-replace-");
  const hubotSession = s.sessions.peek(ref2);
  assert.equal(hubotSession?.account, s.hubotCtx.account, "hubot's session is open");
  // The binding alone moves (a race's outcome): hubot's settled session stays in memory.
  s.hook.bind(ref2, { userId: "U_octocat" });
  answerBuildAs(s.gh, 2, s.head.oid, "octocat");

  assert.equal((await fetch(`${s.pr2}/session`)).status, 200);
  const current = s.sessions.peek(ref2);
  assert.notEqual(current, hubotSession, "hubot's session was dropped");
  assert.equal(current?.account, s.gh.account, "the open built the default's session");
});

void test("a current open meets a stale open in flight: the current identity's session is installed", async (t) => {
  const s = await start(t, "purr-fence-inflight-");
  const pr2 = await readyPr2(s);
  const gate = gateBuildAs(s.gh, 2, s.head.oid, "octocat");
  const stale = fetch(`${pr2}/session`);
  await gate.reached();
  // The binding alone moves: octocat's open is still in flight.
  s.hook.bind(ref2, asHubot);
  answerBuildAs(s.gh, 2, s.head.oid, hubot.login);
  assert.equal((await fetch(`${pr2}/session`)).status, 200);
  const hubotAccount = s.identities.contextFor(asHubot).account;
  const installed = s.sessions.peek(ref2);
  assert.equal(installed?.account, hubotAccount, "hubot's session is installed");

  gate.release();
  const refused = await stale;
  assert.equal(refused.status, 409);
  assert.equal(await codeOf(refused), "account-changed");
  assert.equal(s.sessions.peek(ref2), installed, "hubot's session still serves");
});

/**
 * Sends a POST whose body arrives only when `finish` is called: the request is resolved
 * (its identity included) as soon as its headers arrive.
 */
const postHeld = (url: string, revision: string, body: unknown) => {
  const target = new URL(url);
  const payload = JSON.stringify(body);
  const req = httpRequest({
    hostname: target.hostname,
    port: target.port,
    path: target.pathname,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
      "X-Purr-Account": revision,
      [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL,
    },
  });
  const answer = new Promise<{ status: number; code: unknown }>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
        const parsed = JSON.parse(text) as { code?: unknown };
        resolve({ status: res.statusCode ?? 0, code: parsed.code });
      });
    });
  });
  req.write(payload.slice(0, 1));
  return { finish: () => req.end(payload.slice(1)), answer };
};

/** A GraphQL mutation or a REST write: anything that changes GitHub. */
const isMutation = (r: FakeRecordedRequest): boolean =>
  r.endpoint === "graphql"
    ? /\bmutation\b/.test(queryOf(r))
    : r.method !== "GET" && r.method !== "HEAD";

void test("a write whose binding moves before its open is refused and posts nothing", async (t) => {
  const s = await start(t, "purr-fence-write-");
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  await s.gh.idle();
  // A concrete binding, as a tab's named requests leave it: an unrouted PR's content write
  // routes first and is held as a guess, which would stop it before the fence this checks.
  s.hook.bind(s.ref, { userId: "U_octocat" });
  s.gh.respondAlways(
    "addPullRequestReview(",
    JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_1", body: "" } } },
    }),
  );
  s.gh.respondAlways(
    "addPullRequestReviewThread",
    JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: "PRRT_1" } } } }),
  );
  const reached = requestReached(s.server, "POST", new URL(`${s.pr}/review/comments`).pathname);
  const write = postHeld(`${s.pr}/review/comments`, s.gh.account.revision(), {
    subjectType: "FILE",
    path: "file.txt",
    body: "draft",
    mode: "review",
  });
  // The request resolved octocat on its headers (in microtasks: the PR was bound already);
  // the binding alone moves before its body.
  await reached;
  await new Promise(setImmediate);
  s.hook.bind(s.ref, asHubot);
  write.finish();
  const answered = await write.answer;
  assert.equal(answered.status, 409);
  assert.equal(answered.code, "account-changed");
  assert.deepEqual(s.gh.requests().filter(isMutation), [], "nothing was posted");
});

// The manager on its own: the binding moves in the narrower windows a server race reaches
// only by chance.

const REF: PrRef = { owner: "octo", repo: "fence", number: 1 };

/** A session double on `ledger`, served as `account`. */
const fakeSession = (
  ref: PrRef,
  ledger: Ledger,
  account: Account,
  scope: DisposerScope,
): GitHubSession => ({
  snapshotId: "snapshot-test",
  repo: `${ref.owner}/${ref.repo}`,
  // Only identity matters to the manager; the PR body is never read here.
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  ...sessionChangeOf({ number: ref.number, commits: [] } as unknown as Parameters<
    typeof sessionChangeOf
  >[0]),
  head: "head",
  base: "base",
  state: ledger.state,
  ledger,
  dir: "/tmp/fake",
  owner: { scope, account },
  account,
  deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
});

/**
 * Two identities' deps over `gh` (`bound`, and `other` with an account of its own), and a
 * manager whose binding the test moves: `binding.account` serves the PR, none when null.
 * `build` runs before each build and sees the session the build was handed as `previous`.
 */
const fencedManager = (
  t: TestContext,
  {
    save,
    build,
  }: {
    save?: () => Promise<void>;
    build?: (previous: GitHubSession | undefined) => void | Promise<void>;
  } = {},
) => {
  const gh = fakeGitHub(t);
  gh.respondAlways("viewerViewedState", "!error");
  const dispatch = getOrCreateAppDispatch(gh.github, gh.connectivity, { owns: () => true });
  const bound: BoundDeps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    account: gh.account,
    github: gh.github,
    viewedSync: dispatch.viewedSync,
    baseChangeDeps: dispatch.baseChangeDeps,
    scopeDeps: createScopeDeps({
      connectivity: gh.connectivity,
      account: gh.account,
      scope: gh.scope,
    }),
  };
  const other: BoundDeps = { ...bound, account: fakeAccount() };
  const binding: { account: Account | null } = { account: bound.account };
  const manager = createSessionManager(
    async (ref, ledger, previous) => {
      await build?.(previous);
      return fakeSession(ref, ledger, gh.account, gh.scope);
    },
    save ? { save } : undefined,
    testOwners().forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      connectivity: gh.connectivity,
      scope: gh.scope,
    },
    undefined,
    { stillBound: (_ref, account) => account === binding.account },
  );
  return { manager, bound, other, binding };
};

void test("an open whose binding moves while it is saved is not installed", async (t) => {
  const saving = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  const { manager, bound, binding } = fencedManager(t, {
    save: async () => {
      saving.resolve();
      await saved.promise;
    },
  });
  const opening = manager.open(REF, bound);
  await saving.promise;
  binding.account = null;
  saved.resolve();
  await assert.rejects(opening, AccountChangedError);
  assert.equal(manager.peek(REF), undefined, "nothing was installed");
});

void test("a rebuild whose swap waits out a read is not swapped in once its binding moved", async (t) => {
  const saving = Promise.withResolvers<void>();
  let saves = 0;
  const { manager, bound, binding } = fencedManager(t, {
    save: async () => {
      saves += 1;
      if (saves === 2) saving.resolve();
    },
  });
  const opened = await manager.open(REF, bound);
  const { ledger } = opened.session;
  // A read that takes the ledger's read gate: its optimistic starts each see the revision move.
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let starts = 0;
  const read = ledger.read(async () => {
    starts += 1;
    if (starts <= 3) {
      await ledger.publish({ install: () => {} });
      return;
    }
    holding.resolve();
    await release.promise;
  });
  await holding.promise;

  const rebuilding = manager.rebuild(REF, { bound });
  // The rebuild saved, then its swap waits for the read gate.
  await saving.promise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  binding.account = null;
  release.resolve();
  await read;
  await assert.rejects(rebuilding, AccountChangedError);
  assert.equal(manager.peekEntry(REF), opened, "the open session still serves");
});

void test("an open that outlives a rebind and back installs nothing into the newer open", async (t) => {
  const builds: Array<PromiseWithResolvers<void>> = [];
  const { manager, bound, other, binding } = fencedManager(t, {
    build: async () => {
      const held = Promise.withResolvers<void>();
      builds.push(held);
      await held.promise;
    },
  });
  const first = manager.open(REF, bound);
  await eventually(() => builds.length === 1, "the first open's build");
  // Rebound to the other identity: its open takes the slot while the first still builds.
  binding.account = other.account;
  const second = manager.open(REF, other);
  await eventually(() => builds.length === 2, "the other identity's build");
  // And back: the first open is current again when it finishes.
  binding.account = bound.account;
  builds[0]?.resolve();
  await first;
  assert.equal(manager.peekEntry(REF), undefined, "the other identity's open holds no entry");
  builds[1]?.resolve();
  await assert.rejects(second, AccountChangedError);
});

void test("a rebuild does not carry over another account's serving session", async (t) => {
  const previous: Array<GitHubSession | undefined> = [];
  const { manager, bound, other, binding } = fencedManager(t, {
    build: (handed) => {
      previous.push(handed);
    },
  });
  binding.account = other.account;
  const stale = await manager.open(REF, other);
  // The binding alone moves: the other identity's settled session stays in memory.
  binding.account = bound.account;
  const rebuilt = await manager.rebuild(REF, { bound });
  assert.equal(previous.at(-1), undefined, "the build was handed no previous session");
  assert.notEqual(rebuilt.session, stale.session);
  assert.equal(manager.peekEntry(REF), rebuilt, "the rebuild serves");
});
