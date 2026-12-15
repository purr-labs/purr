// GitHub's Viewed flags follow the tab's identity across a switch (spec §5): imported only
// from it, pushed only from it and only for marks made in that tab, never in bulk.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { PrActingPayload, SyncStatusPayload } from "@purr/api-types";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  answerBuildAs,
  asHubot,
  eventually,
  hubot,
  pullRequest,
  queryOf,
  startWith,
} from "./helpers/multiAccountServer.ts";

const octocat = { login: "octocat", userId: "U_octocat" };

/** The identity key the wire names `userId` by on github.com. */
const keyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;

const withDebounce = (t: TestContext, ms: number): void => {
  const prev = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = String(ms);
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prev;
  });
};

const marksOf = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("markFileAsViewed"));

const viewedReadsOf = (gh: FakeGitHub) =>
  gh.requests().filter((r) => queryOf(r).includes("viewerViewedState"));

const viewedAnswer = (state: "VIEWED" | "UNVIEWED"): string =>
  pullRequest({
    files: {
      nodes: [{ path: "file.txt", viewerViewedState: state }],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  });

/** PR 1 open as octocat, hubot stored too; GitHub accepts every Viewed push. */
const startOpen = async (t: TestContext, prefix: string) => {
  const s = await startWith(t, prefix, { others: [hubot] });
  s.gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR" } } } }),
  );
  const opened = await fetch(`${s.pr}/session`, named(octocat.userId));
  assert.equal(opened.status, 200, await opened.clone().text());
  await s.gh.idle();
  return s;
};

type Started = Awaited<ReturnType<typeof startOpen>>;

const named = (userId: string): RequestInit => ({
  headers: { "x-purr-identity": keyOf(userId) },
});

const revisionOf = (s: Started, userId: string): string =>
  userId === octocat.userId
    ? s.gh.account.revision()
    : s.identities.contextFor({ userId }).account.revision();

/** Marks file.txt reviewed (or not) from a tab acting as `userId`. */
const mark = (s: Started, userId: string, reviewed = true): Promise<Response> =>
  fetch(`${s.pr}/reviewed`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": revisionOf(s, userId),
      "x-purr-identity": keyOf(userId),
    },
    body: JSON.stringify({
      path: "file.txt",
      commit: "head",
      reviewed,
      expectedHead: s.head.oid,
      mode: "shown",
    }),
  });

/** Switches PR 1's tab to hubot and opens it again as hubot. */
const switchToHubot = async (s: Started): Promise<void> => {
  const res = await fetch(`${s.pr}/acting`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-purr-identity": keyOf(octocat.userId) },
    body: JSON.stringify({ identityKey: keyOf(hubot.userId) }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.equal(((await res.json()) as PrActingPayload).identityKey, keyOf(hubot.userId));
  await s.identities.contextFor(asHubot).account.ready;
  answerBuildAs(s.gh, 1, s.head.oid, hubot.login);
  const opened = await fetch(`${s.pr}/session`, named(hubot.userId));
  assert.equal(opened.status, 200, await opened.clone().text());
  await s.gh.idle();
};

void test("after a switch a Viewed push for a new mark goes only to the new identity", async (t) => {
  withDebounce(t, 10);
  const s = await startOpen(t, "purr-tab-viewed-new-mark-");
  await switchToHubot(s);
  const before = marksOf(s.gh).length;
  const res = await mark(s, hubot.userId);
  assert.equal(res.status, 200, await res.clone().text());
  await eventually(() => marksOf(s.gh).length > before, "the Viewed push");
  await s.gh.idle();
  assert.deepEqual(
    marksOf(s.gh).map((r) => r.login),
    [hubot.login],
    "pushed once, as hubot",
  );
});

void test("a switch pushes nothing into the new identity's Viewed flags", async (t) => {
  withDebounce(t, 10);
  const s = await startOpen(t, "purr-tab-viewed-no-bulk-");
  assert.equal((await mark(s, octocat.userId)).status, 200);
  await eventually(() => marksOf(s.gh).length === 1, "octocat's Viewed push");
  await s.gh.idle();

  await switchToHubot(s);
  // A refresh is where an owed Viewed sync would run.
  answerBuildAs(s.gh, 1, s.head.oid, hubot.login);
  const refreshed = await fetch(`${s.pr}/refresh`, {
    method: "POST",
    headers: { "x-purr-identity": keyOf(hubot.userId) },
  });
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  await new Promise((resolve) => setTimeout(resolve, 100));
  await s.gh.idle();
  assert.deepEqual(
    marksOf(s.gh).map((r) => r.login),
    [octocat.login],
    "nothing is pushed as hubot",
  );
});

void test("a pending Viewed push of the old identity is dropped by the switch", async (t) => {
  withDebounce(t, 300);
  const s = await startOpen(t, "purr-tab-viewed-dropped-");
  assert.equal((await mark(s, octocat.userId)).status, 200);
  await switchToHubot(s);
  await new Promise((resolve) => setTimeout(resolve, 600));
  await s.gh.idle();
  assert.deepEqual(marksOf(s.gh), [], "the buffered push was never sent");
  const status = await fetch(`${s.pr}/sync-status`, named(hubot.userId));
  assert.equal(status.status, 200, await status.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const sync = (await status.json()) as SyncStatusPayload;
  assert.deepEqual(sync.pending, [], "nothing waits as hubot either");
  assert.deepEqual(sync.failed, []);
});

void test("after a switch Viewed flags are imported only from the new identity", async (t) => {
  const s = await startWith(t, "purr-tab-viewed-import-", { others: [hubot] });
  s.gh.respondAlways("viewerViewedState", viewedAnswer("VIEWED"), { as: octocat.login });
  s.gh.respondAlways("viewerViewedState", viewedAnswer("UNVIEWED"), { as: hubot.login });
  const opened = await fetch(`${s.pr}/session`, named(octocat.userId));
  assert.equal(opened.status, 200, await opened.clone().text());
  await s.gh.idle();
  assert.ok(viewedReadsOf(s.gh).length > 0, "octocat's flags were imported");
  const before = viewedReadsOf(s.gh).length;

  await switchToHubot(s);
  await eventually(() => viewedReadsOf(s.gh).length > before, "hubot's Viewed import");
  await s.gh.idle();
  const after = viewedReadsOf(s.gh).slice(before);
  assert.deepEqual(
    after.map((r) => r.login),
    after.map(() => hubot.login),
    "every import after the switch reads hubot's flags",
  );
});
