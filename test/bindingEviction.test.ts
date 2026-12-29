// Binding registries evict (S4-05): a PR's binding, served record and unanswered guess notice go,
// memory only, once no live presence names the PR, it has no session and no flight (nor a
// request holding its binding) is in progress. Checked when a session is removed, on any presence
// update and when a binding flight ends; never through `drop`/`leave`, so per-PR state such as
// an owed Viewed record stays. A reopen binds the PR again as boot does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import {
  CLIENT_PROTOCOL,
  CLIENT_PROTOCOL_HEADER,
  prApiPath,
  type PrActingPayload,
} from "@purr/api-types";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getOrCreateAppDispatch } from "../src/appDispatch.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { createViewedSync } from "../src/viewedSync.ts";
import { createSessionBindings, type IdentityContexts } from "../src/identityContexts.ts";
import { pollerOf } from "../src/server.ts";
import type { PrRef } from "../src/sessions.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import {
  answerRoutingAs,
  asHubot,
  eventually,
  hubot,
  queryOf,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";
import { viewedTarget } from "./helpers/viewedTarget.ts";
import { githubKey } from "./helpers/changeKeys.ts";
import { askIdentities } from "./helpers/serverReads.ts";

type Started = Awaited<ReturnType<typeof startWith>>;

const octocat = { login: "octocat", userId: "U_octocat" };
const refOf = (number: number): PrRef => ({ owner: "octo", repo: "smoke", number });
const keyOf = (ref: PrRef): string => `${ref.owner}/${ref.repo}#${ref.number}`;
/** `ref`'s locator, spelled out as the wire names it. */
const locatorOf = (ref: PrRef): string =>
  `github:github.com:${ref.owner}/${ref.repo}#${ref.number}`;
/** `userId`'s identity key on github.com, spelled out as the wire names it. */
const identityKeyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;
const prUrl = (s: Started, ref: PrRef): string =>
  `${new URL(s.pr).origin}${prApiPath({ locator: locatorOf(ref) })}`;

const bodyOf = async <T>(response: Response): Promise<T> => {
  const text = await response.text();
  assert.ok(response.ok, `expected 2xx, got ${response.status}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as T;
};

const getActing = (s: Started, ref: PrRef, userId?: string): Promise<Response> =>
  fetch(
    `${prUrl(s, ref)}/acting`,
    userId === undefined ? {} : { headers: { "x-purr-identity": identityKeyOf(userId) } },
  );

/** A window's presence: the PRs it shows a tab for. */
const show = async (s: Started, seq: number, refs: PrRef[], window = "w1"): Promise<void> => {
  const res = await fetch(`${new URL(s.pr).origin}/api/presence`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ window, seq, prs: refs.map(locatorOf) }),
  });
  assert.equal(res.status, 200, await res.clone().text());
};

/** What the registries still hold, by PR key, sorted. */
const retained = (s: Started): { bound: string[]; served: string[] } => {
  const { bound, served } = s.hook.retained();
  return { bound: bound.map(keyOf).toSorted(), served: served.map(keyOf).toSorted() };
};

/** The PRs with a session (open or opening), by PR key. */
const withSession = (s: Started): Set<string> => new Set(s.sessions.openRefs().map(keyOf));

void test("200 open/close cycles leave no binding for a PR with no presence and no session", async (t) => {
  const s = await startWith(t, "purr-evict-cycles-", {});
  // PR 1: opened with a session, then closed. Its session stays (no owner release), and so
  // does its binding: retained sessions are counted separately.
  await show(s, 1, [s.ref]);
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  let seq = 2;
  await show(s, seq++, []);
  for (let n = 2; n <= 201; n++) {
    const ref = refOf(n);
    await show(s, seq++, [ref]);
    // An acting-only tab: the tab strip's acting read binds it; no session is opened.
    assert.equal(
      (await bodyOf<PrActingPayload>(await getActing(s, ref))).identityKey,
      identityKeyOf(octocat.userId),
    );
    await show(s, seq++, []);
  }
  const sessions = withSession(s);
  const { bound, served } = retained(s);
  assert.deepEqual([...sessions], [keyOf(s.ref)], "PR 1's session is retained");
  assert.deepEqual(
    bound.filter((key) => !sessions.has(key)),
    [],
    "no binding without presence or session",
  );
  assert.deepEqual(
    served.filter((key) => !sessions.has(key)),
    [],
    "no record without presence or session",
  );
  assert.deepEqual(bound, [keyOf(s.ref)], "the retained session keeps its binding");
  assert.deepEqual(served, [keyOf(s.ref)]);
});

void test("an acting-only ref stays bound until the next presence update, then is evicted", async (t) => {
  const s = await startWith(t, "purr-evict-acting-only-", {});
  const ref = refOf(7);
  // No window has named it yet: the acting read binds it, and nothing evicts it before the
  // next presence or session event (no timer).
  await bodyOf<PrActingPayload>(await getActing(s, ref));
  assert.deepEqual(retained(s), { bound: [keyOf(ref)], served: [keyOf(ref)] });
  // A presence naming it keeps it.
  await show(s, 1, [ref]);
  assert.deepEqual(retained(s).bound, [keyOf(ref)]);
  // Any presence update that no longer names it evicts it, another window's included.
  await show(s, 1, [], "w2");
  assert.deepEqual(retained(s).bound, [keyOf(ref)], "w1 still shows it");
  await show(s, 2, []);
  assert.deepEqual(retained(s), { bound: [], served: [] });
  // A reopen binds it again as at boot.
  await bodyOf<PrActingPayload>(await getActing(s, ref));
  assert.deepEqual(s.hook.identityOf(ref), { userId: octocat.userId });
});

void test("a presence update older than the window's last, refused its lease, still evicts", async (t) => {
  const s = await startWith(t, "purr-evict-refused-lease-", {});
  const ref = refOf(7);
  await show(s, 5, []);
  await bodyOf<PrActingPayload>(await getActing(s, ref));
  assert.deepEqual(retained(s).bound, [keyOf(ref)]);
  await show(s, 4, [ref]);
  assert.deepEqual(retained(s), { bound: [], served: [] }, "the refused update leases nothing");
});

void test("a failed open leaves no binding once its tab closes", async (t) => {
  const s = await startWith(t, "purr-evict-failed-open-", {});
  const ref = refOf(9);
  await show(s, 1, [ref]);
  // PR 1's open takes the build answers the fake queued; GitHub then fails PR 9's read.
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  s.gh.respondWhen("query PurrPullRequest(", { status: 502, body: "bad gateway" });
  const opened = await fetch(`${prUrl(s, ref)}/session`);
  assert.notEqual(opened.status, 200, "the open failed");
  assert.equal(withSession(s).has(keyOf(ref)), false, "the failed open left no session");
  assert.ok(retained(s).bound.includes(keyOf(ref)), "still shown: kept");
  await show(s, 2, []);
  // PR 1 keeps its binding by its session; PR 9 has neither presence nor session.
  assert.deepEqual(retained(s), { bound: [keyOf(s.ref)], served: [keyOf(s.ref)] });
});

void test("an owed Viewed record survives eviction and reopen", async (t) => {
  const owners = createPrOwners();
  const s = await startWith(t, "purr-evict-owed-", {}, { owners });
  const state = s.gh.account.state();
  assert.equal(state.kind, "signed-in");
  const principal = state.principal;
  const github = s.identities.default.github;
  const viewedSync = getOrCreateAppDispatch(
    github,
    s.gh.connectivity,
    // The server already created this dispatch; `owns` only matters on creation.
    { owns: () => true },
  ).viewedSync;
  const key = legacyKey(s.ref);
  const stateDir = process.env.PURR_STATE_DIR ?? "";
  const recordFile = join(stateDir, "octo__smoke__1.viewed.json");
  const onDisk = (): unknown => JSON.parse(readFileSync(recordFile, "utf8"));

  // This process owns the PR (no session yet); an unmark whose push fails is owed on disk.
  await show(s, 1, [s.ref]);
  await bodyOf<PrActingPayload>(await getActing(s, s.ref));
  await owners.forHost("github.com").acquire("octo/smoke", 1);
  await viewedSync.pushViewedChanges(
    key,
    viewedTarget("PR_1"),
    [{ path: "a.ts", reviewed: false }],
    () => Promise.reject(new Error("offline")),
  );
  viewedSync.markOwed(key, principal);
  const owed = { version: 2, owner: octocat.userId, paths: ["a.ts"] };
  assert.deepEqual(onDisk(), owed);

  // The PR is let go and its tab closed: no session, so its binding is evicted, memory only.
  await owners.release(githubKey(key));
  await show(s, 2, []);
  assert.equal(s.hook.identityOf(s.ref), undefined, "evicted");
  assert.deepEqual(onDisk(), owed, "the owed record stays on disk");
  assert.equal(viewedSync.willOweOnSwitch(key, principal), true, "and in memory");

  // A fresh controller (a restart) reads the record back from disk.
  const fresh = createViewedSync({ github, owns: (k) => owners.holds(githubKey(k)) });
  t.after(() => fresh.stop());
  fresh.loadOwed(key);
  assert.equal(fresh.keepsLocalDecision(key, "a.ts"), true, "the unmark stays protected");

  // Reopened: bound again as at boot, the PR owned again; online, the owed sync is settled then.
  await show(s, 3, [s.ref]);
  const reopened = await fetch(`${s.pr}/session`);
  assert.equal(reopened.status, 200, await reopened.text());
  assert.deepEqual(s.hook.identityOf(s.ref), { userId: octocat.userId });
  await eventually(() => !existsSync(recordFile), "the reopen settles the owed sync");
});

/** The identity read the tab strip's batch sends (`/api/lists/identity`). */
const isIdentityRead = (request: FakeRecordedRequest): boolean =>
  queryOf(request).includes("PrIdentityFields");

const identityAnswer = (number: number, headOid: string, login: string): string =>
  JSON.stringify({
    data: {
      p0: {
        pullRequest: {
          number,
          title: `PR ${number} as ${login}`,
          url: `https://github.com/octo/smoke/pull/${number}`,
          state: "OPEN",
          isDraft: false,
          headRefOid: headOid,
          headRefName: `feature-${number}`,
          baseRefName: "main",
          updatedAt: "2026-09-01T00:09:00Z",
          author: { login: "author" },
          repository: { nameWithOwner: "octo/smoke" },
        },
      },
      rateLimit: { cost: 1, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
    },
  });

void test("a late poll result for an evicted PR lands as no one's: its binding stays evicted", async (t) => {
  const s = await startWith(t, "purr-evict-late-poll-", { others: [hubot] });
  const ref = refOf(3);
  const poller = pollerOf(s.server);
  assert.ok(poller);
  s.gh.respondAlways("PrIdentityFields", identityAnswer(3, s.head.oid, octocat.login), {
    as: octocat.login,
  });
  // PR 3's tab acts as hubot: bound to hubot, no session.
  await s.hook.rebind(refOf(2), asHubot);
  await s.identities.liveFor(asHubot)?.account.ready;
  await show(s, 1, [ref]);
  assert.equal(
    (await bodyOf<PrActingPayload>(await getActing(s, ref, hubot.userId))).identityKey,
    identityKeyOf(hubot.userId),
  );
  assert.equal(s.hook.contextOf(ref), s.identities.liveFor(asHubot));

  // The tab strip reads PR 3 as hubot; the answer waits.
  const gate = s.gh.respondWhenGated("PrIdentityFields", identityAnswer(3, s.head.oid, "hubot"), {
    as: hubot.login,
  });
  const strip = askIdentities(new URL(s.pr).origin, [locatorOf(ref)]);
  await gate.reached();
  // The tab closes: PR 3 is evicted while hubot's read is in flight.
  await show(s, 2, []);
  assert.equal(s.hook.identityOf(ref), undefined, "evicted");
  assert.equal(s.hook.contextOf(ref), s.identities.default, "it reads as at boot now");
  gate.release();
  await strip;
  await s.gh.idle();

  // The late answer revives no binding, and is not kept as what PR 3 reads as now.
  assert.equal(s.hook.identityOf(ref), undefined);
  assert.equal(s.hook.servedBy(ref), null);
  const record = poller.identityRecord(ref);
  const title = record === null || "inaccessible" in record.value ? null : record.value.title;
  assert.notEqual(title, "PR 3 as hubot", "hubot's late read was forgotten");
  assert.ok(
    s.gh.requests().filter(isIdentityRead).length >= 1,
    "the strip read went out as hubot first",
  );
});

/**
 * Sends a write's headers at once and its body only when `send` is called, so the test can act
 * between the request's resolution and its admission (which waits for the body).
 */
const slowWrite = (
  url: string,
  headers: Record<string, string>,
  body: string,
): {
  send: () => void;
  abort: () => void;
  response: Promise<{ status: number; text: string }>;
} => {
  const req = httpRequest(url, {
    method: "POST",
    // A raw request, not `fetch`: it names the client protocol itself, as the web client does.
    headers: {
      ...headers,
      [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL,
      "content-type": "application/json",
      "content-length": `${body.length}`,
    },
  });
  const response = new Promise<{ status: number; text: string }>((resolve, reject) => {
    req.on("response", (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
  });
  req.flushHeaders();
  // A failed test never sends the body: aborting lets the server close.
  return { send: () => req.end(body), abort: () => req.destroy(), response };
};

void test("a write to a PR whose notice is unanswered is refused before its body arrives, so no eviction races its admission", async (t) => {
  const s = await startWith(t, "purr-evict-admission-", { others: [hubot] });
  // Routing guesses octocat (only octocat may write): a content write asks first.
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [], permission: "WRITE" });
  s.gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C1" } } } } }),
  );
  await show(s, 1, [s.ref]);
  const write = slowWrite(
    `${s.pr}/review/conversation`,
    { "x-purr-account": s.gh.account.revision(), "x-purr-identity": identityKeyOf(octocat.userId) },
    JSON.stringify({ body: "hello" }),
  );
  write.response.catch(() => {});
  // The write routed the PR: a guess, its notice unanswered. Its body is never sent: the
  // refusal comes before it, so nothing is admitted while the tab closes.
  const { status, text } = await Promise.race([
    write.response,
    new Promise<{ status: number; text: string }>((resolve) =>
      setTimeout(() => resolve({ status: 0, text: "no answer before the body" }), 3_000),
    ),
  ]);
  // The tab closes meanwhile: a presence update with nothing shown, no session yet.
  await show(s, 2, []);
  // Never left pending: the server closes at teardown.
  write.abort();
  assert.equal(status, 409, text);
  assert.match(text, /identity-unanswered/);
  await s.gh.idle();
  assert.deepEqual(
    s.gh.requests().filter((r) => queryOf(r).includes("addComment(")),
    [],
    "nothing posts",
  );
});

void test("an eviction racing a rebind waits for it; the flight's end evicts what nothing keeps", async (t) => {
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  const ref = refOf(3);
  const usableGate = Promise.withResolvers<void>();
  let gated = false;
  // A rebind waits on hubot's usability check while the test sweeps.
  const contexts: IdentityContexts = {
    ...gh.identities,
    usable: async (identity) => {
      if (gated) await usableGate.promise;
      return gh.identities.usable(identity);
    },
  };
  let shown = true;
  let left = 0;
  const bindings = createSessionBindings(contexts, {
    leave: () => {
      left++;
    },
    shown: () => shown,
    sessionKeys: () => new Set(),
  });
  await bindings.resolve(ref);
  assert.deepEqual(bindings.identityOf(ref), { userId: octocat.userId });

  gated = true;
  const rebinding = bindings.rebind(ref, asHubot);
  shown = false;
  // The rebind is a flight in progress: nothing is evicted under it.
  assert.deepEqual(bindings.evictIdle(), []);
  assert.deepEqual(bindings.identityOf(ref), { userId: octocat.userId });
  usableGate.resolve();
  const answer = await rebinding;
  assert.equal(answer.ctx, gh.identities.liveFor(asHubot));
  const leftByRebind = left;

  // Its flight's end: shown nowhere, no session, nothing held: evicted, memory only.
  await eventually(() => bindings.identityOf(ref) === undefined, "evicted at the flight's end");
  assert.equal(bindings.servedBy(ref), null);
  assert.equal(left, leftByRebind, "eviction never leaves (no per-PR reset)");

  // A held use keeps it past its flight's end, and its release evicts nothing by itself.
  const release = bindings.hold(ref);
  await bindings.resolve(ref);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(bindings.identityOf(ref), { userId: octocat.userId }, "held");
  release();
  assert.deepEqual(bindings.identityOf(ref), { userId: octocat.userId }, "released, not swept");
  assert.deepEqual(bindings.evictIdle([ref]), [ref], "the next moment evicts it");
});

void test("an unanswered guess is discarded with its binding: a reopen routes again and a write asks again", async (t) => {
  const s = await startWith(t, "purr-evict-guess-", { others: [hubot] });
  answerRoutingAs(s.gh, octocat.login, { requestedReviewers: [], permission: "WRITE" });
  const ref = refOf(4);
  const routingReads = (): number =>
    s.gh.requests().filter((r) => queryOf(r).includes("PurrPullRequestRouting")).length;
  await show(s, 1, [ref]);
  const guessed = await bodyOf<PrActingPayload>(await getActing(s, ref));
  assert.deepEqual(guessed.notice, { reason: "write-access", from: null });
  const readsBefore = routingReads();

  await show(s, 2, []);
  assert.equal(s.hook.identityOf(ref), undefined, "evicted");
  assert.equal(s.hook.notice(ref), null, "its guess went with it");

  // Reopened: routed again, a fresh guess.
  await show(s, 3, [ref]);
  const reopened = await bodyOf<PrActingPayload>(await getActing(s, ref));
  assert.deepEqual(reopened.notice, { reason: "write-access", from: null });
  assert.ok(routingReads() > readsBefore, "routed again");
  // A content write asks once more.
  const held = await fetch(`${prUrl(s, ref)}/review/conversation`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": s.gh.account.revision(),
      "x-purr-identity": identityKeyOf(octocat.userId),
    },
    body: JSON.stringify({ body: "hello" }),
  });
  assert.equal(held.status, 409, await held.clone().text());
  assert.match(await held.text(), /identity-unanswered/);
});
