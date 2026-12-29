// The lists over every server (`/api/lists/…`): two engines, each over its own fake GitHub,
// answering together. What one server's accounts make of their lists is browseMerged.test.ts's,
// and what one server's search asks is search.test.ts's; here it is what the servers have to do
// with each other: one order, one wait, a cursor each, and nothing of one asked or said for another.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  isSearchComplete,
  type ListsActivityPayload,
  type ListsBrowseBody,
  type ListsBrowsePayload,
  type ListsIdentityBody,
  type ListsIdentityPayload,
  type ListsRecentPayload,
  type ListsSearchPayload,
} from "@purr/api-types";

import { fingerprint } from "../src/account/fingerprints.ts";
import { encodeBrowseCursor } from "../src/browseMerged.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { createLists } from "../src/mergedLists.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { isGatedWrite, slotsOf } from "../src/server.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeAnswer, FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import {
  allReady,
  HOSTS,
  startTwoEngines,
  tokenOn,
  type Host,
  type TwoEngines,
  type TwoEnginesOptions,
} from "./helpers/twoEngines.ts";

const [DOTCOM, GHE] = HOSTS;
const HOUR = 3_600_000;
const NOW = Date.now();
const SEARCH = "search(query:$q";

const hubot = { login: "hubot", userId: "U_hubot" };
const key = (host: Host, userId = "U_octocat"): string => `github:${host}:${userId}`;

interface Pr {
  number: number;
  hoursAgo: number;
}

const page = (prs: readonly Pr[], { cursor, total }: { cursor?: string; total?: number } = {}) =>
  JSON.stringify({
    data: {
      search: {
        issueCount: total ?? prs.length,
        pageInfo: { hasNextPage: cursor !== undefined, endCursor: cursor ?? null },
        nodes: prs.map(({ number, hoursAgo }) => ({
          __typename: "PullRequest",
          number,
          title: `PR ${number}`,
          repository: { nameWithOwner: "octo/smoke" },
          updatedAt: new Date(NOW - hoursAgo * HOUR).toISOString(),
          createdAt: new Date(NOW - hoursAgo * HOUR).toISOString(),
          commits: { nodes: [] },
        })),
      },
      rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T00:00:00Z" },
    },
  });

const variablesOf = ({ body }: FakeRecordedRequest): Record<string, unknown> =>
  typeof body === "object" &&
  body !== null &&
  "variables" in body &&
  typeof body.variables === "object"
    ? { ...body.variables }
    : {};
const isSearch = ({ body }: FakeRecordedRequest): boolean => JSON.stringify(body).includes(SEARCH);
/** Where a search goes on from; "start" for a first page. */
const placeOf = (request: FakeRecordedRequest): string => {
  const { after } = variablesOf(request);
  return typeof after === "string" ? after : "start";
};
/** Each search `gh` was sent, as its login and where it went on from. */
const searches = (gh: FakeGitHub): string[] =>
  gh
    .requests()
    .filter(isSearch)
    .map((request) => `${request.login ?? "?"} ${placeOf(request)}`);

/** `gh`'s answer to every search, or to `login`'s. */
const answers = (gh: FakeGitHub, answer: FakeAnswer, login?: string): void =>
  gh.respondAlways(SEARCH, answer, login === undefined ? undefined : { as: login });

/** Who asked `gh`, and what: a search by its words, size and place, and any other by its query. */
const askedOf = (gh: FakeGitHub, since: number): string[] =>
  gh
    .requests()
    .slice(since)
    .map((request) => {
      const { q, first, after, number } = variablesOf(request);
      const { body } = request;
      const query =
        typeof body === "object" && body !== null && "query" in body ? String(body.query) : "";
      const [read = ""] = /viewer \{|PrIdentityFields|PurrPullRequestStatus/.exec(query) ?? [];
      const prs = [...query.matchAll(/pullRequest\(number:(\d+)\)/g)].map(([, pr]) => pr);
      const what =
        q === undefined
          ? [read, ...prs, ...(number === undefined ? [] : [number])]
          : [q, first, ...(after === undefined ? [] : [after])];
      return `${request.login}: ${what.join(" ")}`;
    });

/** As `answers`, by where a search goes on from, `start` for a first page. */
const answersFrom = (gh: FakeGitHub, places: Record<string, FakeAnswer>, login?: string): void =>
  answers(
    gh,
    (request: FakeRecordedRequest) => {
      const after = placeOf(request);
      const answer = places[after];
      assert.ok(answer !== undefined, `nothing answers a search from ${after}`);
      return answer;
    },
    login,
  );

const BAD_GATEWAY = { status: 502, body: { message: "Bad gateway" } } as const;

const EVERYTHING: ListsBrowseBody = {
  scope: "all",
  filter: "involves",
  state: "open",
  sort: "updated-desc",
};

const post = async (two: TwoEngines, body: unknown): Promise<Response> =>
  await fetch(`${two.base}/api/lists/browse`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const list = async (
  two: TwoEngines,
  body: Partial<ListsBrowseBody> = {},
): Promise<ListsBrowsePayload> => {
  const res = await post(two, { ...EVERYTHING, ...body });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own answer
  return JSON.parse(text) as ListsBrowsePayload;
};
const refusal = async (res: Response): Promise<{ status: number; code?: string }> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own refusal
  const { code } = (await res.json()) as { code?: string };
  return { status: res.status, code };
};

/** Starts the two servers, hubot beside each first account of a host in `withHubot`, ready. */
const start = async (
  t: TestContext,
  { withHubot = [], ...options }: TwoEnginesOptions & { withHubot?: readonly Host[] } = {},
): Promise<TwoEngines> => {
  const two = await startTwoEngines(t, {
    github: Object.fromEntries(withHubot.map((host) => [host, { others: [hubot] }])),
    ...options,
  });
  for (const host of withHubot) {
    await two.gh[host].identities.contextFor({ userId: hubot.userId }).account.ready;
  }
  return two;
};

/** The list as the server makes it, without HTTP, whose own timers a fake clock would stop. */
const inProcess = (two: TwoEngines) => {
  const slots = slotsOf(two.server);
  assert.ok(slots);
  return createLists({ hosts: slots }).browse;
};

const numbersOf = ({ rows }: { rows: readonly { number: number }[] }): number[] =>
  rows.map(({ number }) => number);
const statusesOf = ({ sources }: ListsBrowsePayload): (readonly [string, string])[] =>
  sources.map(({ identityKey, status }) => [identityKey, status] as const);
const hostsOf = ({ hosts }: ListsBrowsePayload): (readonly [string, string])[] =>
  hosts.map(({ host, status }) => [host, status] as const);

/** Lets everything run that waits for no timer. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
};
const track = <T>(promise: Promise<T>) => {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  tracked.catch(() => {});
  return { promise: tracked, settled: () => settled };
};

// One list ---------------------------------------------------------------------------------------

void test("rows of two servers come as one list, newest first, each with its server and account", async (t) => {
  const two = await start(t);
  answers(
    two.gh[DOTCOM],
    page([
      { number: 1, hoursAgo: 1 },
      { number: 4, hoursAgo: 4 },
    ]),
  );
  answers(
    two.gh[GHE],
    page([
      { number: 2, hoursAgo: 2 },
      { number: 3, hoursAgo: 3 },
    ]),
  );
  const revisions = HOSTS.map((host) => two.gh[host].account.revision());
  const answer = await list(two);
  assert.deepEqual(
    answer.rows.map(({ number, host, as }) => [number, host, as]),
    [
      [1, DOTCOM, [key(DOTCOM)]],
      [2, GHE, [key(GHE)]],
      [3, GHE, [key(GHE)]],
      [4, DOTCOM, [key(DOTCOM)]],
    ],
  );
  assert.equal(answer.total, 4);
  assert.deepEqual(statusesOf(answer), [
    [key(DOTCOM), "ok"],
    [key(GHE), "ok"],
  ]);
  assert.deepEqual(hostsOf(answer), [
    [DOTCOM, "ok"],
    [GHE, "ok"],
  ]);
  assert.deepEqual(
    answer.stamps,
    HOSTS.map((host, at) => ({ host, identityKey: key(host), revision: revisions[at] })),
  );
  assert.equal(answer.next, undefined);
  two.checkTokens();
});

void test("the same owner/repo#n on two servers is two rows", async (t) => {
  const two = await start(t);
  for (const host of HOSTS) answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }]));
  const { rows } = await list(two);
  assert.deepEqual(
    rows.map(({ repoPath, number, locator }) => [repoPath, number, locator]),
    HOSTS.map((host) => ["octo/smoke", 1, two.locator(host)]),
  );
});

void test("words typed are searched on every server, best matches first, with no further page", async (t) => {
  const two = await start(t);
  answers(
    two.gh[DOTCOM],
    page(
      [
        { number: 1, hoursAgo: 9 },
        { number: 2, hoursAgo: 1 },
      ],
      { cursor: "MORE" },
    ),
  );
  answers(two.gh[GHE], page([{ number: 3, hoursAgo: 5 }]));
  const answer = await list(two, { q: "fix the build" });
  assert.deepEqual(numbersOf(answer), [1, 3, 2]);
  assert.equal(answer.next, undefined);
  assert.equal((await post(two, { ...EVERYTHING, q: "fix", next: { [DOTCOM]: "x" } })).status, 400);
});

// One wait ---------------------------------------------------------------------------------------

void test("two servers share one wait of 1.5 seconds, also when each has one account", async (t) => {
  for (const withHubot of [[], [DOTCOM, GHE]] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one pair of servers after the other
    const two = await start(t, { withHubot });
    const first = two.gh[DOTCOM].respondWhenGated(SEARCH, page([{ number: 1, hoursAgo: 1 }]), {
      as: "octocat",
    });
    const slow = ["octo-ent", ...withHubot.slice(1).map(() => hubot.login)].map((login) =>
      two.gh[GHE].respondWhenGated(SEARCH, page([{ number: 2, hoursAgo: 2 }]), { as: login }),
    );
    if (withHubot.length > 0) {
      // A second good answer, later: it starts no wait of its own.
      answers(two.gh[DOTCOM], page([]), hubot.login);
    }
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const answer = track(inProcess(two)(EVERYTHING, new AbortController().signal));
    // oxlint-disable-next-line no-await-in-loop -- as above
    await settle();
    if (withHubot.length === 0) {
      t.mock.timers.tick(60_000);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await settle();
      assert.equal(answer.settled(), false, "nobody has answered yet: nothing is counted");
    }
    first.release();
    // oxlint-disable-next-line no-await-in-loop -- as above
    await settle();
    t.mock.timers.tick(1_499);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await settle();
    assert.equal(answer.settled(), false, "the others still have time");
    t.mock.timers.tick(1);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await settle();
    assert.equal(answer.settled(), true, "the wait was one server's, or began again");
    // oxlint-disable-next-line no-await-in-loop -- as above
    const said = await answer.promise;
    t.mock.timers.reset();
    assert.deepEqual(numbersOf(said), [1]);
    const late = said.sources.filter(({ status }) => status === "loading");
    assert.deepEqual(
      late.map(({ identityKey, retryAfterMs }) => [identityKey, retryAfterMs]),
      [key(GHE), ...(withHubot.length > 0 ? [key(GHE, hubot.userId)] : [])].map((k) => [k, 1000]),
    );
    for (const gate of slow) gate.release();
  }
});

void test("when every account fails, the answer comes when the last one has", async (t) => {
  const two = await start(t);
  answers(two.gh[DOTCOM], BAD_GATEWAY);
  const slow = two.gh[GHE].respondWhenGated(SEARCH, BAD_GATEWAY);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = track(inProcess(two)(EVERYTHING, new AbortController().signal));
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(answer.settled(), false, "a failure started the wait");
  slow.release();
  await settle();
  const said = await answer.promise;
  t.mock.timers.reset();
  assert.deepEqual(
    said.sources.map(({ status }) => status),
    ["error", "error"],
  );
  assert.deepEqual(
    said.hosts.map(({ remote }) => remote?.status),
    ["error", "error"],
  );
});

void test("a server nobody can act on is in the same wait, which it doesn't start", async (t) => {
  for (const how of ["refused", "signed out"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one pair of servers after the other
    const two = await start(t);
    const { account } = two.gh[GHE];
    // oxlint-disable-next-line no-await-in-loop -- as above
    if (how === "signed out") await account.signOut();
    else {
      // oxlint-disable-next-line no-await-in-loop -- as above
      await account.reportUnauthorized(await account.lease(), fingerprint(tokenOn(GHE)));
    }
    assert.equal(account.state().kind, "signed-out");
    // Asked who it is, it reads `gh` again and checks what that says with its server.
    const lease = account.lease.bind(account);
    const slow = Promise.withResolvers<void>();
    t.mock.method(account, "lease", async () => {
      await slow.promise;
      return await lease();
    });
    const first = two.gh[DOTCOM].respondWhenGated(SEARCH, page([{ number: 1, hoursAgo: 1 }]));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const answer = track(inProcess(two)(EVERYTHING, new AbortController().signal));
    // oxlint-disable-next-line no-await-in-loop -- as above
    await settle();
    t.mock.timers.tick(60_000);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await settle();
    assert.equal(answer.settled(), false, "nobody has answered yet: nothing is counted");
    first.release();
    // oxlint-disable-next-line no-await-in-loop -- as above
    await settle();
    t.mock.timers.tick(1_500);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await settle();
    const inTime = answer.settled();
    slow.resolve();
    // oxlint-disable-next-line no-await-in-loop -- as above
    const said = await answer.promise;
    t.mock.timers.reset();
    assert.equal(inTime, true, `github.com's rows waited for a server that is ${how}`);
    assert.deepEqual(numbersOf(said), [1]);
    assert.deepEqual(hostsOf(said), [
      [DOTCOM, "ok"],
      [GHE, "ok"],
    ]);
    assert.equal(said.hosts[1]?.remote?.code, "signed-out", "that much is known");
    assert.deepEqual(
      said.stamps.map(({ host }) => host),
      [DOTCOM],
      "nobody read the other",
    );
  }
});

void test("a server's refusal to say who is signed in starts no wait", async (t) => {
  const two = await start(t);
  await two.gh[GHE].account.signOut();
  const first = two.gh[DOTCOM].respondWhenGated(SEARCH, page([{ number: 1, hoursAgo: 1 }]));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = track(inProcess(two)(EVERYTHING, new AbortController().signal));
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  const settled = answer.settled();
  first.release();
  await answer.promise;
  t.mock.timers.reset();
  assert.equal(settled, false);
});

void test("looking up who the viewer is holds a first page no longer than the wait", async (t) => {
  const two = await start(t, { hosts: [DOTCOM] });
  answers(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }]));
  const viewer = two.gh[DOTCOM].respondWhenGated("viewer { id login }", "{}");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = track(inProcess(two)(EVERYTHING, new AbortController().signal));
  await settle();
  t.mock.timers.tick(1_499);
  await settle();
  assert.equal(answer.settled(), false, "it is part of what is waited for");
  t.mock.timers.tick(1);
  await settle();
  assert.equal(answer.settled(), true);
  t.mock.timers.reset();
  viewer.release();
  assert.deepEqual(numbersOf(await answer.promise), [1]);
});

// Load more --------------------------------------------------------------------------------------

void test("Load more resumes each account where it stopped, and asks a finished one nothing", async (t) => {
  const two = await start(t, { withHubot: [DOTCOM] });
  answersFrom(
    two.gh[DOTCOM],
    {
      start: page([{ number: 1, hoursAgo: 1 }], { cursor: "OCTO_1", total: 60 }),
      OCTO_1: page([{ number: 5, hoursAgo: 5 }]),
    },
    "octocat",
  );
  answers(two.gh[DOTCOM], page([{ number: 2, hoursAgo: 2 }]), hubot.login);
  answersFrom(two.gh[GHE], {
    start: page([{ number: 3, hoursAgo: 3 }], { cursor: "GHE_1", total: 70 }),
    GHE_1: page([{ number: 4, hoursAgo: 4 }], { cursor: "GHE_2", total: 70 }),
    GHE_2: page([{ number: 6, hoursAgo: 6 }]),
  });
  const first = await list(two);
  assert.deepEqual(numbersOf(first), [1, 2, 3]);
  assert.deepEqual(Object.keys(first.next ?? {}), [DOTCOM, GHE]);
  assert.equal(first.totalExact, false);

  const second = await list(two, { next: first.next });
  assert.deepEqual(numbersOf(second), [4, 5]);
  assert.deepEqual(Object.keys(second.next ?? {}), [GHE], "github.com has nothing more");

  const third = await list(two, { next: second.next });
  assert.deepEqual(numbersOf(third), [6]);
  assert.equal(third.next, undefined);
  assert.deepEqual(hostsOf(third), [[GHE, "ok"]], "only who had more was asked");
  assert.deepEqual(searches(two.gh[DOTCOM]).toSorted(), [
    "hubot start",
    "octocat OCTO_1",
    "octocat start",
  ]);
  assert.deepEqual(searches(two.gh[GHE]), ["octo-ent start", "octo-ent GHE_1", "octo-ent GHE_2"]);
});

void test("Load more waits for every account, however slow", async (t) => {
  const two = await start(t);
  answersFrom(two.gh[DOTCOM], {
    start: page([{ number: 1, hoursAgo: 1 }], { cursor: "OCTO_1" }),
    OCTO_1: page([{ number: 3, hoursAgo: 3 }]),
  });
  answers(two.gh[GHE], page([{ number: 2, hoursAgo: 2 }], { cursor: "GHE_1" }));
  const { next } = await list(two);
  const slow = two.gh[GHE].respondWhenGated(SEARCH, page([{ number: 4, hoursAgo: 4 }]));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const more = track(inProcess(two)({ ...EVERYTHING, next }, new AbortController().signal));
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(more.settled(), false);
  slow.release();
  assert.deepEqual(numbersOf(await more.promise), [3, 4]);
});

void test("an account that fails during Load more goes on from the same place next time", async (t) => {
  const two = await start(t);
  answersFrom(two.gh[DOTCOM], {
    start: page([{ number: 1, hoursAgo: 1 }], { cursor: "OCTO_1" }),
    OCTO_1: page([{ number: 3, hoursAgo: 3 }], { cursor: "OCTO_2" }),
    OCTO_2: page([{ number: 5, hoursAgo: 5 }]),
  });
  const first = page([{ number: 2, hoursAgo: 2 }], { cursor: "GHE_1" });
  answersFrom(two.gh[GHE], { start: first, GHE_1: BAD_GATEWAY });
  const { next } = await list(two);
  const failing = await list(two, { next });
  assert.deepEqual(numbersOf(failing), [3]);
  assert.deepEqual(statusesOf(failing), [
    [key(DOTCOM), "ok"],
    [key(GHE), "error"],
  ]);
  assert.equal(failing.next?.[GHE], next?.[GHE], "its place is as it was");

  answersFrom(two.gh[GHE], { start: first, GHE_1: page([{ number: 4, hoursAgo: 4 }]) });
  assert.deepEqual(numbersOf(await list(two, { next: failing.next })), [4, 5]);
});

void test("the only account of the only server keeps its place too", async (t) => {
  const two = await start(t, { hosts: [DOTCOM] });
  answersFrom(two.gh[DOTCOM], {
    start: page([{ number: 1, hoursAgo: 1 }], { cursor: "OCTO_1", total: 60 }),
    OCTO_1: BAD_GATEWAY,
  });
  const first = await list(two);
  const failing = await list(two, { next: first.next });
  assert.deepEqual([failing.rows, failing.next], [[], first.next]);
  assert.equal(failing.hosts[0]?.remote?.status, "error");
});

void test("twelve accounts with the longest positions go through HTTP and back", async (t) => {
  const others = Array.from({ length: 11 }, (_, at) => ({
    login: `bot${at}`,
    userId: `U_${String(at).padEnd(60, "x")}`,
  }));
  const two = await startTwoEngines(t, { github: { [DOTCOM]: { others } } });
  for (const { userId } of others) {
    // oxlint-disable-next-line no-await-in-loop -- one account after the other
    await two.gh[DOTCOM].identities.contextFor({ userId }).account.ready;
  }
  const longPlaceOf = (login: string): string => login.padEnd(512, "+/");
  answers(two.gh[DOTCOM], (request: FakeRecordedRequest) => {
    const login = request.login ?? "";
    return placeOf(request) === "start"
      ? page([{ number: 1, hoursAgo: 1 }], { cursor: longPlaceOf(login) })
      : page([]);
  });
  answers(two.gh[GHE], page([]));
  const { next } = await list(two);
  await list(two, { next });
  const more = searches(two.gh[DOTCOM]).filter((asked) => !asked.endsWith(" start"));
  assert.deepEqual(
    more.toSorted(),
    ["octocat", ...others.map(({ login }) => login)]
      .map((login) => `${login} ${longPlaceOf(login)}`)
      .toSorted(),
  );
});

void test("a server added between two pages breaks nothing", async (t) => {
  const alone = await start(t, { hosts: [DOTCOM] });
  answers(alone.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }], { cursor: "OCTO_1", total: 60 }));
  const { next, sources } = await list(alone);
  assert.deepEqual(sources, [], "the only account is not named");

  const two = await start(t);
  answersFrom(two.gh[DOTCOM], { OCTO_1: page([{ number: 3, hoursAgo: 3 }]) });
  const more = await list(two, { next });
  assert.deepEqual(numbersOf(more), [3]);
  assert.deepEqual(more.rows[0]?.as, [key(DOTCOM)]);
  assert.deepEqual(searches(two.gh[GHE]), [], "it was not part of the first page");

  // And one that is gone again takes only its own part with it.
  const cursors = { ...next, "gone.example.com": "anything" };
  assert.deepEqual(numbersOf(await list(two, { next: cursors })), [3]);
});

void test("a position nobody can go on from is refused, and never read as a first page", async (t) => {
  const two = await start(t);
  for (const host of HOSTS) {
    answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }], { cursor: "PLACE" }));
  }
  const { next } = await list(two);
  const asked = HOSTS.map((host) => searches(two.gh[host]).length);
  const someoneElse = encodeBrowseCursor({ U_gone: "PLACE" });
  const refused: Record<string, string>[] = [
    {},
    { "gone.example.com": next?.[DOTCOM] ?? "" },
    { "GitHub.com": next?.[DOTCOM] ?? "" },
    { constructor: next?.[DOTCOM] ?? "" },
    { [DOTCOM]: "not a cursor" },
    { [DOTCOM]: someoneElse, [GHE]: someoneElse },
    { [DOTCOM]: encodeBrowseCursor({ U_octocat: "x".repeat(513) }) },
    { [DOTCOM]: "x".repeat(200_000) },
  ];
  for (const position of refused) {
    // oxlint-disable-next-line no-await-in-loop -- one refusal after the other
    const said = await refusal(await post(two, { ...EVERYTHING, next: position }));
    assert.deepEqual(said, { status: 409, code: "list-changed" }, JSON.stringify(position));
  }
  for (const position of ["text", ["text"], { [DOTCOM]: 1 }, null]) {
    // oxlint-disable-next-line no-await-in-loop -- as above
    const { status } = await post(two, { ...EVERYTHING, next: position });
    assert.equal(status, 400, JSON.stringify(position));
  }
  assert.deepEqual(
    HOSTS.map((host) => searches(two.gh[host]).length),
    asked,
  );
  // One server's accounts can still go on, so the list does.
  const partly = { [DOTCOM]: someoneElse, [GHE]: next?.[GHE] ?? "" };
  assert.deepEqual(hostsOf(await list(two, { next: partly })), [
    [DOTCOM, "ok"],
    [GHE, "ok"],
  ]);
});

void test("a cursor goes only to the server it is named under", async (t) => {
  const two = await start(t);
  answersFrom(two.gh[DOTCOM], {
    start: page([], { cursor: "OCTO_1" }),
    OCTO_1: page([]),
  });
  answers(two.gh[GHE], page([]));
  const { next } = await list(two);
  // Both servers have a user of this id, so the engine itself could not tell.
  await list(two, { next });
  assert.deepEqual(searches(two.gh[GHE]), ["octo-ent start"]);
});

// Who is asked -----------------------------------------------------------------------------------

void test("a scoped list goes to its server only", async (t) => {
  const two = await start(t);
  for (const host of HOSTS) answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }]));
  const before = two.gh[DOTCOM].requests().length;
  const answer = await list(two, { scope: `repo:${GHE}/octo/smoke` });
  assert.deepEqual(hostsOf(answer), [[GHE, "ok"]]);
  assert.deepEqual(answer.rows[0]?.as, [key(GHE)], "it is still named: purr has two accounts");
  assert.equal(two.gh[DOTCOM].requests().length, before);
  const [asked] = two.gh[GHE].requests().filter(isSearch);
  assert.ok(asked);
  assert.match(String(variablesOf(asked).q), /repo:octo\/smoke/);
});

void test("a filter for one server's account asks the other nothing", async (t) => {
  const two = await start(t, { withHubot: [GHE] });
  for (const host of HOSTS) answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }]));
  const before = two.gh[GHE].requests().length;
  const answer = await list(two, { identities: [key(DOTCOM)] });
  assert.deepEqual(statusesOf(answer), [
    [key(DOTCOM), "ok"],
    [key(GHE), "unselected"],
    [key(GHE, hubot.userId), "unselected"],
  ]);
  // Scoped to that other server, it still never means everyone.
  for (const filter of ["involves", "all"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one list after the other
    const elsewhere = await list(two, {
      scope: `owner:${GHE}/octo`,
      filter,
      identities: [key(DOTCOM)],
    });
    assert.deepEqual(elsewhere.rows, []);
  }
  assert.equal(two.gh[GHE].requests().length, before);
  // One that names no account of any server is left out, as ever.
  const stale = await list(two, { identities: ["github:gone.example.com:U_x", "nonsense"] });
  assert.equal(stale.rows.length, 2);
});

void test("a filter's account that can't act brings nobody else of its server, while another of it can", async (t) => {
  const two = await start(t, { withHubot: [DOTCOM] });
  for (const host of HOSTS) answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }]));
  const { account } = two.gh[DOTCOM].identities.contextFor({ userId: hubot.userId });
  await account.reportUnauthorized(await account.lease(), fingerprint(`token_${hubot.login}`));
  const HUBOT = key(DOTCOM, hubot.userId);
  const answer = await list(two, { identities: [HUBOT, key(GHE)] });
  assert.deepEqual(
    answer.rows.map(({ as }) => as),
    [[key(GHE)]],
  );
  assert.deepEqual(statusesOf(answer), [
    [key(DOTCOM), "unselected"],
    [HUBOT, "signed-out"],
    [key(GHE), "ok"],
  ]);
  assert.deepEqual(searches(two.gh[DOTCOM]), []);
  // The filter is one over all servers, whatever the scope.
  const scoped = await list(two, {
    scope: `owner:${DOTCOM}/octo`,
    identities: [HUBOT, key(GHE)],
  });
  assert.deepEqual(scoped.rows, []);
  // None of it can act: everyone, as with one server.
  assert.equal((await list(two, { identities: [HUBOT] })).rows.length, 2);
});

void test("All asks one account of the server it is scoped to, and nobody without a scope", async (t) => {
  const two = await start(t, { withHubot: [DOTCOM, GHE] });
  for (const host of HOSTS) answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }]));
  const asked = (): string[][] => HOSTS.map((host) => searches(two.gh[host]));
  const { hosts } = await list(two, { filter: "all" });
  assert.deepEqual(
    hosts.map(({ remote }) => remote?.code),
    ["needs-scope", "needs-scope"],
  );
  assert.deepEqual(asked(), [[], []]);
  await list(two, { filter: "all", scope: `owner:${GHE}/octo` });
  assert.deepEqual(asked(), [[], ["octo-ent start"]]);
});

void test("a row's account is certain although another server is late", async (t) => {
  const two = await start(t, { withHubot: [DOTCOM] });
  answers(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }]), "octocat");
  answers(two.gh[DOTCOM], page([]), hubot.login);
  const slow = two.gh[GHE].respondWhenGated(SEARCH, page([]));
  const answer = await list(two);
  slow.release();
  assert.deepEqual(statusesOf(answer).at(-1), [key(GHE), "loading"]);
  assert.deepEqual(answer.rows[0]?.via, [key(DOTCOM)]);
});

void test("an account signed in but not written down yet is one like the others", async (t) => {
  const two = await start(t);
  const { account } = two.gh[GHE];
  t.mock.method(account, "identities", () => []);
  t.mock.method(account, "storedUserId", () => null);
  answers(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }]));
  const slow = two.gh[GHE].respondWhenGated(SEARCH, page([{ number: 2, hoursAgo: 2 }]));
  const answer = await list(two);
  slow.release();
  assert.deepEqual(answer.rows[0]?.as, [key(DOTCOM)], "there are two accounts");
  assert.deepEqual(hostsOf(answer), [
    [DOTCOM, "ok"],
    [GHE, "loading"],
  ]);
});

// A server that can't answer ---------------------------------------------------------------------

/** The servers with `host`'s held up until `release`, or never started when `fails`. */
const startHeld = async (t: TestContext, held: readonly Host[], fails: readonly Host[] = []) => {
  const gate = Promise.withResolvers<void>();
  t.mock.method(console, "error", () => {});
  const two = await startTwoEngines(t, {
    source: (host, source) => ({
      ...source,
      make: async (signal, shared) => {
        if (fails.includes(host)) throw new Error("no such server");
        if (held.includes(host)) await gate.promise;
        return await source.make(signal, shared);
      },
    }),
  });
  const slots = slotsOf(two.server);
  assert.ok(slots);
  for (const host of HOSTS) {
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    if (!held.includes(host)) await slots.whenReady(host).catch(() => {});
    answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }]));
  }
  return { two, release: gate.resolve };
};

void test("a server that is loading or could not be started keeps nothing from the others", async (t) => {
  const { two: loading, release } = await startHeld(t, [GHE]);
  const without = await list(loading);
  assert.deepEqual(numbersOf(without), [1]);
  const [, late] = without.hosts;
  assert.equal(late?.status, "loading");
  assert.ok((late?.retryAfterMs ?? 0) > 0);
  assert.deepEqual(without.rows[0]?.as, [key(DOTCOM)], "its accounts aren't known: they count");
  const next = {
    [DOTCOM]: encodeBrowseCursor({ U_octocat: "HERE" }),
    [GHE]: encodeBrowseCursor({ U_octocat: "THERE" }),
  };
  assert.deepEqual(
    (await list(loading, { next })).next,
    { [GHE]: next[GHE] },
    "it keeps its place",
  );
  release();
  await allReady(loading.server);
  assert.equal((await list(loading)).rows.length, 2);

  const { two: failed } = await startHeld(t, [], [DOTCOM]);
  const rest = await list(failed);
  assert.deepEqual(hostsOf(rest), [
    [DOTCOM, "failed"],
    [GHE, "ok"],
  ]);
  assert.match(rest.hosts[0]?.remote?.message ?? "", /no such server/);
  assert.equal(rest.rows.length, 1);
});

void test("a filter's account on a server that isn't ready may act yet", async (t) => {
  const { two, release } = await startHeld(t, [GHE]);
  const answer = await list(two, { identities: [key(GHE)], scope: `owner:${DOTCOM}/octo` });
  release();
  assert.deepEqual(answer.rows, []);
  assert.deepEqual(statusesOf(answer), [[key(DOTCOM), "unselected"]]);
});

void test("whether a filter's account can act is asked once its server is ready", async (t) => {
  const { two, release } = await startHeld(t, [DOTCOM]);
  const answer = track(list(two, { identities: [key(DOTCOM, "U_gone")] }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(answer.settled(), false, "it may act yet");
  release();
  // It can't: everyone is asked, on the other server too.
  assert.deepEqual(statusesOf(await answer.promise), [
    [key(DOTCOM), "ok"],
    [key(GHE), "ok"],
  ]);
});

void test("while no server is ready the first that will be is waited for", async (t) => {
  const { two, release } = await startHeld(t, [DOTCOM], [GHE]);
  const answer = track(list(two));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(answer.settled(), false);
  // What can't be read, or is of no server here, is refused all the same.
  assert.equal((await post(two, { ...EVERYTHING, scope: "nonsense" })).status, 400);
  const unserved = await post(two, { ...EVERYTHING, scope: "owner:gone.example.com/octo" });
  assert.deepEqual(await refusal(unserved), { status: 404, code: "unserved-host" });
  release();
  assert.deepEqual(hostsOf(await answer.promise), [
    [DOTCOM, "ok"],
    [GHE, "failed"],
  ]);

  const { two: none } = await startHeld(t, [], HOSTS);
  assert.deepEqual(await refusal(await post(none, EVERYTHING)), {
    status: 503,
    code: "host-failed",
  });
});

void test("a server that breaks as it is asked is its own failure, which names no other", async (t) => {
  const two = await start(t);
  for (const host of HOSTS) {
    answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }], { cursor: "PLACE" }));
  }
  const { next } = await list(two);
  const logged = t.mock.method(console, "error", () => {});
  const slots = slotsOf(two.server);
  assert.ok(slots);
  const broken = slots.phaseOf(GHE);
  assert.ok(broken.phase === "ready");
  t.mock.method(broken.engine, "browse", () => Promise.reject(new Error("a secret path")));
  for (const more of [undefined, next]) {
    // oxlint-disable-next-line no-await-in-loop -- one page after the other
    const answer = await list(two, { next: more });
    assert.equal(answer.rows.length, 1);
    const { status, remote } = answer.hosts[1] ?? {};
    assert.deepEqual([status, remote?.message], ["failed", "could not list its pull requests"]);
    assert.equal(answer.next?.[GHE], more?.[GHE], "it keeps the place it had");
  }
  assert.equal(logged.mock.callCount(), 2);
});

void test("a server nobody is signed in to takes nothing from the others", async (t) => {
  const two = await start(t);
  for (const host of HOSTS) answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }]));
  await two.gh[GHE].account.signOut();
  const answer = await list(two);
  assert.deepEqual(
    answer.rows.map(({ host }) => host),
    [DOTCOM],
  );
  assert.equal(answer.hosts[0]?.remote?.status, "ok");
  assert.equal(answer.hosts[1]?.remote?.code, "signed-out");
});

// Whose the answer is ----------------------------------------------------------------------------

void test("what was read as an account that changed meanwhile does not go out", async (t) => {
  for (const hosts of [HOSTS, [GHE]] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    const two = await start(t, { hosts });
    answers(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }]));
    const { account } = two.gh[GHE];
    const before = account.revision();
    const slow = two.gh[GHE].respondWhenGated(SEARCH, page([{ number: 2, hoursAgo: 2 }]));
    const asked = list(two);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await slow.reached();
    // oxlint-disable-next-line no-await-in-loop -- as above
    await account.signOut();
    assert.notEqual(account.revision(), before);
    slow.release();
    // oxlint-disable-next-line no-await-in-loop -- as above
    const { rows, stamps, next, hosts: said } = await asked;
    assert.deepEqual(numbersOf({ rows }), hosts.length > 1 ? [1] : []);
    assert.deepEqual(
      stamps.filter(({ host }) => host === GHE),
      [],
    );
    assert.equal(next?.[GHE], undefined);
    assert.deepEqual(
      said.find(({ host }) => host === GHE),
      { host: GHE, status: "loading", retryAfterMs: 1000 },
    );
  }
});

void test("the only account of the only server is stamped too, and its answer names no account", async (t) => {
  const two = await start(t, { hosts: [DOTCOM] });
  answers(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }]));
  const res = await post(two, EVERYTHING);
  assert.equal(res.headers.get("x-purr-account"), null);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own answer
  const { stamps } = (await res.json()) as ListsBrowsePayload;
  const revision = two.gh[DOTCOM].account.revision();
  assert.deepEqual(stamps, [{ host: DOTCOM, identityKey: key(DOTCOM), revision }]);
  // As every snapshot of it says it, or the page would drop what it has just read.
  const hosts: { hosts: { state: { auth: { identities: { revision: string }[] } } }[] } =
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
    (await (await fetch(`${two.base}/api/hosts`)).json()) as never;
  assert.equal(hosts.hosts[0]?.state.auth.identities[0]?.revision, revision);
});

// One server, as before --------------------------------------------------------------------------

void test("with one server the list and its requests are what they were before there were several", async (t) => {
  const inbox = "is:pr is:open user:octo involves:@me sort:updated-desc 50";
  const every = "is:pr is:open user:octo sort:updated-desc 50";
  // As recorded when a list was of the only server. With one account the rows are in GitHub's
  // order; several are put in one by their dates.
  for (const [withHubot, filter, requests, rows, total, exact] of [
    [
      [],
      "involves",
      [`octocat: ${inbox}`, "octocat: viewer {", `octocat: ${inbox} PLACE`],
      [[2], [1]],
      60,
      undefined,
    ],
    [
      [],
      "all",
      [`octocat: ${every}`, "octocat: viewer {", `octocat: ${every} PLACE`],
      [[2], [1]],
      60,
      undefined,
    ],
    [
      [DOTCOM],
      "involves",
      [
        `octocat: ${inbox}`,
        `hubot: ${inbox}`,
        "octocat: viewer {",
        `octocat: ${inbox} PLACE`,
        `hubot: ${inbox} OTHER`,
      ],
      [
        [1, "octocat"],
        [4, "hubot"],
        [2, "octocat"],
      ],
      123,
      false,
    ],
    [
      [DOTCOM],
      "all",
      [`octocat: ${every}`, "octocat: viewer {", `octocat: ${every} PLACE`],
      [
        [1, "octocat"],
        [2, "octocat"],
      ],
      62,
      false,
    ],
  ] as const) {
    const which = `${withHubot.length + 1} accounts, ${filter}`;
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    const two = await start(t, { hosts: [DOTCOM], withHubot });
    const gh = two.gh[DOTCOM];
    // In GitHub's order, which is not that of its dates.
    const first = [
      { number: 2, hoursAgo: 5 },
      { number: 1, hoursAgo: 1 },
    ];
    const more = page([{ number: 3, hoursAgo: 6 }]);
    const places = { start: page(first, { cursor: "PLACE", total: 60 }), PLACE: more };
    answersFrom(gh, places, "octocat");
    const own = page([{ number: 4, hoursAgo: 2 }], { cursor: "OTHER", total: 60 });
    answersFrom(gh, { start: own, OTHER: more }, hubot.login);
    const before = gh.requests().length;
    const asked = { scope: `owner:${DOTCOM}/octo`, filter };
    // oxlint-disable-next-line no-await-in-loop -- as above
    const answer = await list(two, asked);
    // oxlint-disable-next-line no-await-in-loop -- as above
    const rest = await list(two, { ...asked, next: answer.next });
    assert.deepEqual(askedOf(gh, before), requests, which);
    assert.deepEqual([answer.total, answer.totalExact], [total, exact], which);
    assert.deepEqual(
      answer.rows.map(({ number, as = [] }) => [number, ...as]),
      rows.map(([number, login]) =>
        login === undefined ? [number] : [number, key(DOTCOM, `U_${login}`)],
      ),
      which,
    );
    assert.deepEqual(numbersOf(rest), [3], which);
  }
});

/** gh's account of an install from before identities, which GitHub could not be asked about yet. */
const UNKNOWN_YET = {
  legacyAuto: true,
  fingerprintKnown: false,
  fetchViewer: () => Promise.reject(new GitHubNetworkError("network down")),
};

void test("an account that is not verified yet reads its list, and goes on in it", async (t) => {
  for (const hosts of [[DOTCOM], HOSTS] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one pair of servers after the other
    const two = await start(t, { hosts, github: { [DOTCOM]: UNKNOWN_YET } });
    const { account } = two.gh[DOTCOM];
    assert.equal(account.state().kind, "unverified");
    assert.equal(account.storedUserId(), null);
    answersFrom(two.gh[DOTCOM], {
      start: page([{ number: 1, hoursAgo: 1 }], { cursor: "PLACE", total: 60 }),
      PLACE: page([{ number: 2, hoursAgo: 2 }]),
    });
    answers(two.gh[GHE], page([]));
    // oxlint-disable-next-line no-await-in-loop -- as above
    const first = await list(two);
    assert.deepEqual(numbersOf(first), [1]);
    const stamps = first.stamps.filter(({ host }) => host === DOTCOM);
    assert.deepEqual(stamps, [{ host: DOTCOM, identityKey: null, revision: account.revision() }]);
    // oxlint-disable-next-line no-await-in-loop -- as above
    assert.deepEqual(numbersOf(await list(two, { next: first.next })), [2]);
    // Whoever is signed in after it has not read that far.
    // oxlint-disable-next-line no-await-in-loop -- as above
    await account.signOut();
    // oxlint-disable-next-line no-await-in-loop -- as above
    const refused = await refusal(await post(two, { ...EVERYTHING, next: first.next }));
    assert.deepEqual(refused, { status: 409, code: "list-changed" });
  }
});

void test("the only account's own refresh is not held back while requests run low", async (t) => {
  const two = await start(t, { hosts: [DOTCOM] });
  answers(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }]));
  two.gh[DOTCOM].github.budget.record("graphql", {
    remaining: 400,
    limit: 5000,
    resetAt: "2099-01-01T00:00:00Z",
  });
  assert.deepEqual(numbersOf(await list(two, { background: true })), [1]);
});

void test("several accounts leave requests for what the user asks while they run low", async (t) => {
  const two = await start(t, { hosts: [DOTCOM], withHubot: [DOTCOM] });
  answers(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }]));
  const low = { remaining: 400, limit: 5000, resetAt: "2099-01-01T00:00:00Z" };
  two.gh[DOTCOM].github.budget.record("graphql", low);
  const [first] = statusesOf(await list(two, { background: true }));
  assert.deepEqual(first, [key(DOTCOM), "budget"]);
  assert.deepEqual(statusesOf(await list(two))[0], [key(DOTCOM), "ok"]);
});

void test("the only account's place is refused once GitHub refuses its token", async (t) => {
  const two = await start(t, { hosts: [DOTCOM] });
  const { account } = two.gh[DOTCOM];
  answers(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }], { cursor: "PLACE" }));
  const { next } = await list(two);
  const token = fingerprint(tokenOn(DOTCOM));
  await account.reportUnauthorized(await account.lease(), token);
  assert.equal(account.state().kind, "signed-out");
  assert.notEqual(account.storedUserId(), null, "it is still stored");
  const refused = await refusal(await post(two, { ...EVERYTHING, next }));
  assert.deepEqual(refused, { status: 409, code: "list-changed" });
});

void test("signed out, the only account's place is refused and its first page says why", async (t) => {
  const two = await start(t, { hosts: [DOTCOM] });
  answers(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }], { cursor: "PLACE" }));
  const { next } = await list(two);
  await two.gh[DOTCOM].account.signOut();
  const refused = await refusal(await post(two, { ...EVERYTHING, next }));
  assert.deepEqual(refused, { status: 409, code: "list-changed" });
  const [host] = (await list(two)).hosts;
  assert.deepEqual([host?.remote?.status, host?.remote?.code], ["error", "signed-out"]);
});

void test("a list asked for as its account was signed out says so, and is of nobody", async (t) => {
  const two = await start(t, { hosts: [DOTCOM] });
  const { account } = two.gh[DOTCOM];
  const revision = account.revision();
  const lease = account.lease.bind(account);
  t.mock.method(account, "lease", async () => {
    await account.signOut();
    return await lease();
  });
  const { hosts, stamps } = await list(two);
  assert.equal(hosts[0]?.remote?.code, "signed-out");
  assert.notEqual(account.revision(), revision);
  assert.deepEqual(stamps, []);
  assert.deepEqual((await list(two)).stamps, [], "as once nobody is signed in");
});

// The request ------------------------------------------------------------------------------------

const stopsWithItsPage = async (
  t: TestContext,
  path: string,
  bodyOf: (q: string) => unknown,
): Promise<void> => {
  const two = await start(t);
  for (const host of HOSTS) finds(two.gh[host], page([]));
  // The finder's reads that no words are asked for with come first.
  await find(two, "");
  // A search under way on each server's one lane, so that the next waits behind it.
  const busy = HOSTS.map((host) => two.gh[host].respondWhenGated(SEARCH, page([])));
  const first = send(two, path, bodyOf("first words"));
  await Promise.all(busy.map((gate) => gate.reached()));
  const given = new AbortController();
  const second = fetch(`${two.base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(bodyOf("second words")),
    signal: given.signal,
  });
  second.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  given.abort();
  await assert.rejects(second);
  await new Promise((resolve) => setTimeout(resolve, 100));
  for (const gate of busy) gate.release();
  await first;
  for (const host of HOSTS) {
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    await two.gh[host].idle();
    const words = wordsAsked(two.gh[host]).filter((asked) => asked !== "");
    assert.deepEqual(words, ["first words"], host);
  }
};

void test("a request the page gave up stops its searches on every server", async (t) => {
  await stopsWithItsPage(t, "/api/lists/browse", (q) => ({ ...EVERYTHING, q }));
});

void test("a finder's search the page gave up stops on every server", async (t) => {
  await stopsWithItsPage(t, "/api/lists/search", (q) => ({ q, scope: EVERY_PR }));
});

void test("a request that can't be read is refused before any server is asked", async (t) => {
  const two = await start(t);
  const { scope: _scope, ...unscoped } = EVERYTHING;
  for (const body of [[], unscoped, { ...EVERYTHING, authors: "alice" }, { ...EVERYTHING, q: 1 }]) {
    // oxlint-disable-next-line no-await-in-loop -- one refusal after the other
    assert.equal((await post(two, body)).status, 400, JSON.stringify(body));
  }
  const tooLarge = await post(two, { ...EVERYTHING, q: "x".repeat(256 * 1024) });
  assert.equal(tooLarge.status, 400);
  assert.match(await tooLarge.text(), /too large/);
  assert.deepEqual(
    HOSTS.map((host) => searches(two.gh[host])),
    [[], []],
  );
});

void test("it is no write: a page of any version may ask it", () => {
  for (const name of ["browse", "search", "identity"]) {
    assert.equal(isGatedWrite("POST", `/api/lists/${name}`, false), false);
  }
});

// The finder -------------------------------------------------------------------------------------

const EVERY_PR = "all";
const send = async (two: TwoEngines, path: string, body?: unknown): Promise<Response> =>
  await fetch(
    `${two.base}${path}`,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
const said = async <T>(answer: Promise<Response>): Promise<T> => {
  const res = await answer;
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.equal(res.headers.get("x-purr-account"), null, "it is no one account's");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own answer
  return JSON.parse(text) as T;
};
const find = async (
  two: TwoEngines,
  q: string,
  scope: string = EVERY_PR,
): Promise<ListsSearchPayload> =>
  await said<ListsSearchPayload>(send(two, "/api/lists/search", { q, scope }));
const recents = async (two: TwoEngines): Promise<ListsRecentPayload> =>
  await said<ListsRecentPayload>(send(two, "/api/lists/recent"));
const titles = async (
  two: TwoEngines,
  body: Partial<ListsIdentityBody>,
): Promise<ListsIdentityPayload> =>
  await said<ListsIdentityPayload>(
    send(two, "/api/lists/identity", { prs: [], refs: [], ...body }),
  );
const tabActivity = async (
  two: TwoEngines,
  prs: readonly string[],
): Promise<ListsActivityPayload> =>
  await said<ListsActivityPayload>(
    send(two, `/api/lists/activity?${new URLSearchParams({ prs: prs.join(","), active: "" })}`),
  );

/** `gh`'s answer to typed words, and to what is read before any are. */
const finds = (gh: FakeGitHub, typed: FakeAnswer, before: FakeAnswer = page([])): void =>
  answers(gh, (request: FakeRecordedRequest) => {
    const answer = wordsOf(request) === "" ? before : typed;
    return typeof answer === "function" ? answer(request) : answer;
  });
/** The words a search has beside its qualifiers. */
const wordsOf = (request: FakeRecordedRequest): string =>
  String(variablesOf(request).q)
    .split(" ")
    .filter((word) => word !== "" && !/^[\w-]+:/.test(word))
    .join(" ");
/** The words each search `gh` was sent had, "" for one that only names a scope. */
const wordsAsked = (gh: FakeGitHub): string[] => gh.requests().filter(isSearch).map(wordsOf);
const foundOn = ({ prs }: ListsSearchPayload): (readonly [string | undefined, number])[] =>
  prs.map(({ host, number }) => [host, number] as const);
const remotesOf = ({ remotes }: ListsSearchPayload): (readonly [string, string])[] =>
  remotes.map(({ host, remote }) => [host, remote.status] as const);

void test("typed words are searched by each server's default account, each result in its server's order", async (t) => {
  const two = await start(t, { withHubot: [DOTCOM] });
  finds(
    two.gh[DOTCOM],
    page([
      { number: 1, hoursAgo: 9 },
      { number: 2, hoursAgo: 1 },
    ]),
  );
  finds(two.gh[GHE], page([{ number: 3, hoursAgo: 5 }]));
  const revisions = HOSTS.map((host) => two.gh[host].account.revision());
  const answer = await find(two, "fix the build");
  assert.deepEqual(foundOn(answer), [
    [DOTCOM, 1],
    [DOTCOM, 2],
    [GHE, 3],
  ]);
  assert.deepEqual(
    answer.prs.map(({ searchRank, locator }) => [searchRank, locator]),
    [
      [0, two.locator(DOTCOM, 1)],
      [1, two.locator(DOTCOM, 2)],
      [0, two.locator(GHE, 3)],
    ],
  );
  assert.deepEqual(remotesOf(answer), [
    [DOTCOM, "ok"],
    [GHE, "ok"],
  ]);
  assert.deepEqual(
    answer.stamps,
    HOSTS.map((host, at) => ({ host, identityKey: key(host), revision: revisions[at] })),
  );
  assert.deepEqual(two.gh[DOTCOM].requestsAs(hubot.login).filter(isSearch), []);
  two.checkTokens();
});

void test("a server whose default account is signed out says so, and the other's results are shown", async (t) => {
  const two = await start(t);
  for (const host of HOSTS) finds(two.gh[host], page([{ number: 1, hoursAgo: 1 }]));
  await two.gh[GHE].account.signOut();
  const answer = await find(two, "fix the build");
  assert.deepEqual(foundOn(answer), [[DOTCOM, 1]]);
  assert.deepEqual(remotesOf(answer), [
    [DOTCOM, "ok"],
    [GHE, "error"],
  ]);
  assert.equal(answer.remotes[1]?.remote.code, "signed-out");
});

void test("a search over a server nobody is signed in to neither starts the wait nor outlasts it", async (t) => {
  const two = await start(t);
  const { account } = two.gh[GHE];
  await account.signOut();
  // Asked who it is, it reads `gh` again and checks what that says with its server.
  const lease = account.lease.bind(account);
  const slow = Promise.withResolvers<void>();
  t.mock.method(account, "lease", async () => {
    await slow.promise;
    return await lease();
  });
  finds(two.gh[DOTCOM], page([]));
  const first = two.gh[DOTCOM].respondWhenGated(SEARCH, page([{ number: 1, hoursAgo: 1 }]));
  const slots = slotsOf(two.server);
  assert.ok(slots);
  const lists = createLists({ hosts: slots });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = track(
    lists.search({ q: "fix the build", scope: EVERY_PR }, new AbortController().signal),
  );
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(answer.settled(), false, "nobody has answered yet: nothing is counted");
  first.release();
  await settle();
  t.mock.timers.tick(1_500);
  await settle();
  const inTime = answer.settled();
  slow.resolve();
  const came = await answer.promise;
  t.mock.timers.reset();
  assert.equal(inTime, true);
  assert.equal(came.remotes[1]?.remote.code, "signed-out", "that much is known");
});

void test("a scoped search or prefetch goes to its server only", async (t) => {
  const two = await start(t);
  for (const host of HOSTS) answers(two.gh[host], page([{ number: 1, hoursAgo: 1 }]));
  const scope = `repo:${GHE}/octo/smoke`;
  const blank = await find(two, "", scope);
  assert.deepEqual(foundOn(blank), [[GHE, 1]]);
  assert.deepEqual(
    blank.stamps.map(({ host }) => host),
    [GHE],
  );
  assert.equal(isSearchComplete(blank.remotes), true);
  const typed = await find(two, "fix the build", scope);
  assert.deepEqual(remotesOf(typed), [[GHE, "local-complete"]]);
  assert.deepEqual(two.gh[DOTCOM].requests().filter(isSearch), []);
  // One it can't read, or of no server here, is refused, and asks none.
  const before = HOSTS.map((host) => two.gh[host].requests().length);
  for (const [bad, expected] of [
    ["nonsense", { status: 400, code: "unreadable-scope" }],
    ["repo:gone.example.com/octo/smoke", { status: 404, code: "unserved-host" }],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one refusal after the other
    const refused = await refusal(await send(two, "/api/lists/search", { q: "x", scope: bad }));
    assert.deepEqual(refused, expected);
  }
  for (const body of [{ q: "x" }, { scope: "all" }, { q: 1, scope: "all" }, []]) {
    // oxlint-disable-next-line no-await-in-loop -- as above
    assert.equal((await send(two, "/api/lists/search", body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(
    HOSTS.map((host) => two.gh[host].requests().length),
    before,
  );
});

void test("a slow server holds up neither the search, nor recents, nor tab titles", async (t) => {
  const two = await start(t);
  finds(two.gh[DOTCOM], page([{ number: 1, hoursAgo: 1 }]));
  answers(two.gh[GHE], page([]));
  const slow = [SEARCH, "PrIdentityFields"].map((read) =>
    two.gh[GHE].respondWhenGated(read, page([])),
  );
  const slots = slotsOf(two.server);
  assert.ok(slots);
  const ghe = slots.phaseOf(GHE);
  assert.ok(ghe.phase === "ready");
  t.mock.method(ghe.engine, "recents", () => new Promise(() => {}));
  const [found, recent, titled] = await Promise.all([
    find(two, "fix the build"),
    recents(two),
    titles(two, { prs: HOSTS.map((host) => two.locator(host)) }),
  ]);
  for (const gate of slow) gate.release();
  assert.deepEqual(foundOn(found), [[DOTCOM, 1]]);
  assert.deepEqual(remotesOf(found), [
    [DOTCOM, "ok"],
    [GHE, "loading"],
  ]);
  assert.ok((found.remotes[1]?.remote.retryAfterMs ?? 0) > 0);
  assert.deepEqual(
    titled.identities.map(({ host }) => host),
    [DOTCOM],
  );
  for (const { hosts, stamps } of [recent, titled]) {
    assert.deepEqual(
      hosts.map(({ host, status }) => [host, status]),
      [
        [DOTCOM, "ok"],
        [GHE, "loading"],
      ],
    );
    assert.ok((hosts[1]?.retryAfterMs ?? 0) > 0);
    assert.deepEqual(
      stamps.map(({ host }) => host),
      [DOTCOM],
      "nothing of the other's is here",
    );
  }
});

void test("a server that is loading or failed is itself in the finder and the tabs, and no other's", async (t) => {
  const { two: loading, release } = await startHeld(t, [GHE]);
  const prs = HOSTS.map((host) => loading.locator(host));
  const parts = async (two: TwoEngines) => {
    const { remotes } = await find(two, "fix the build");
    const { hosts: recent } = await recents(two);
    const { hosts: titled } = await titles(two, { prs });
    const { hosts: active } = await tabActivity(two, prs);
    return [
      remotes.map(({ host, remote }) => [host, remote.status, remote.retryAfterMs]),
      ...[recent, titled, active].map((hosts) =>
        hosts.map(({ host, status, retryAfterMs }) => [host, status, retryAfterMs]),
      ),
    ];
  };
  const late = [
    [DOTCOM, "ok", undefined],
    [GHE, "loading", 2000],
  ];
  assert.deepEqual(await parts(loading), [late, late, late, late]);
  release();
  await allReady(loading.server);

  const { two: failed } = await startHeld(t, [], [DOTCOM]);
  const { remotes } = await find(failed, "fix the build");
  assert.match(remotes[0]?.remote.message ?? "", /could not be started: no such server/);
  assert.equal(remotes[0]?.remote.retryAfterMs, undefined, "its state is told when it changes");
  assert.deepEqual((await parts(failed)).slice(1), [
    [
      [DOTCOM, "failed", undefined],
      [GHE, "ok", undefined],
    ],
    [
      [DOTCOM, "failed", undefined],
      [GHE, "ok", undefined],
    ],
    [
      [DOTCOM, "failed", undefined],
      [GHE, "ok", undefined],
    ],
  ]);
});

void test("a search's scope is read before any server is waited for", async (t) => {
  const { two, release } = await startHeld(t, HOSTS);
  const refused = await Promise.race([
    send(two, "/api/lists/search", { q: "fix", scope: "nothing:like/a/scope" }),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
  ]);
  release();
  assert.equal(refused?.status, 400);
});

void test("a newer keystroke cancels the older search on every server", async (t) => {
  const two = await start(t);
  for (const host of HOSTS) finds(two.gh[host], page([]));
  // The query-independent reads first, so that only the typed words are left to ask for.
  await find(two, "");
  const busy = HOSTS.map((host) => two.gh[host].respondWhenGated(SEARCH, page([])));
  const first = find(two, "first words");
  await Promise.all(busy.map((gate) => gate.reached()));
  const second = find(two, "second words");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const third = find(two, "third words");
  await new Promise((resolve) => setTimeout(resolve, 100));
  for (const gate of busy) gate.release();
  await first;
  // Another window may be the one that typed on: this one's are asked for again, not given up.
  assert.deepEqual(
    (await second).remotes.map(({ remote }) => [remote.status, remote.retryAfterMs]),
    [
      ["loading", 2000],
      ["loading", 2000],
    ],
  );
  await third;
  for (const host of HOSTS) {
    assert.deepEqual(
      wordsAsked(two.gh[host]).filter((words) => words !== ""),
      ["first words", "third words"],
      host,
    );
  }
});

void test("a search says the revision it was asked under", async (t) => {
  const two = await start(t);
  finds(two.gh[DOTCOM], page([]));
  finds(two.gh[GHE], page([]));
  await find(two, "");
  const { account } = two.gh[GHE];
  const before = account.revision();
  const slow = two.gh[GHE].respondWhenGated(SEARCH, page([{ number: 2, hoursAgo: 2 }]));
  const answer = find(two, "fix the build");
  await slow.reached();
  await account.signOut();
  assert.notEqual(account.revision(), before);
  slow.release();
  const stamp = (await answer).stamps.find(({ host }) => host === GHE);
  assert.ok(stamp === undefined || stamp.revision === before);
});

// Recents ----------------------------------------------------------------------------------------

/** The files of saved sessions on each server, last used `at`. */
const saveSessions = (
  saved: readonly { host: Host; number: number; title?: string; at: string }[],
): void => {
  for (const { host, number, title, at } of saved) {
    writeStateFile(storageRoot("state", host), "octo/smoke", number, {
      ...(title === undefined ? {} : { title }),
      lastInteractionAt: at,
    });
  }
};
const SAVED = [
  { host: DOTCOM, number: 1, title: "Dotcom's older", at: "2026-12-01T00:00:00.000Z" },
  { host: GHE, number: 1, title: "GHE's", at: "2026-12-02T00:00:00.000Z" },
  { host: DOTCOM, number: 2, title: "Dotcom's newer", at: "2026-12-03T00:00:00.000Z" },
] as const;

void test("recents: this folder's pull requests first, then the saved ones of all servers by last use", async (t) => {
  const two = await start(t);
  saveSessions(SAVED);
  const before = HOSTS.map((host) => two.gh[host].requests().length);
  const listed = ({ prs }: ListsRecentPayload) =>
    prs.map(({ host, number, source }) => [host, number, source]);
  const saved = [
    [DOTCOM, 2, "session"],
    [GHE, 1, "session"],
    [DOTCOM, 1, "session"],
  ];
  const answer = await recents(two);
  assert.deepEqual(listed(answer), saved);
  assert.deepEqual(
    answer.stamps.map(({ host, revision }) => [host, revision]),
    HOSTS.map((host) => [host, two.gh[host].account.revision()]),
  );
  assert.deepEqual(
    HOSTS.map((host) => two.gh[host].requests().length),
    before,
    "which server the folder is of isn't known: none is asked",
  );
  const slots = slotsOf(two.server);
  assert.ok(slots);
  const ghe = slots.phaseOf(GHE);
  assert.ok(ghe.phase === "ready");
  const own = (await ghe.engine.recents())();
  assert.ok(own);
  const [{ pr } = assert.fail("GHE has a saved session")] = own.saved;
  t.mock.method(ghe.engine, "recents", async () => () => ({
    ...own,
    cwd: [{ ...pr, number: 3, locator: two.locator(GHE, 3), source: "open" as const }],
  }));
  assert.deepEqual(listed(await recents(two)), [[GHE, 3, "open"], ...saved]);
});

void test("saved ones stay listed where nobody is signed in, stamped as nobody's", async (t) => {
  const two = await start(t);
  saveSessions(SAVED);
  await two.gh[GHE].account.signOut();
  const { prs, stamps } = await recents(two);
  assert.equal(prs.length, 3);
  assert.deepEqual(stamps[1], {
    host: GHE,
    identityKey: null,
    revision: two.gh[GHE].account.revision(),
  });
});

// Tab titles and activity ------------------------------------------------------------------------

void test("a #12 in an Enterprise PR's text is looked up on that server", async (t) => {
  const two = await start(t);
  const refs = [{ host: GHE, texts: ["octo/smoke#12"] }];
  const answer = await titles(two, { refs });
  assert.deepEqual(answer.refs, [{ host: GHE, text: "octo/smoke#12", as: [key(GHE)] }]);
  assert.deepEqual(answer.identities, []);
  assert.deepEqual(two.gh[DOTCOM].requests(), [], "the other server isn't asked");
  const both = await titles(two, {
    prs: [two.locator(DOTCOM, 12)],
    refs: HOSTS.map((host) => ({ host, texts: ["octo/smoke#12"] })),
  });
  assert.deepEqual(
    both.refs.map(({ host, text }) => [host, text]),
    HOSTS.map((host) => [host, "octo/smoke#12"]),
  );
  assert.deepEqual(
    both.identities.map(({ locator }) => locator),
    [two.locator(DOTCOM, 12)],
  );
});

void test("a title purr saved confirms no reference on a server that can't be asked", async (t) => {
  const two = await start(t);
  saveSessions(SAVED);
  await two.gh[GHE].account.signOut();
  const answer = await titles(two, {
    prs: [two.locator(GHE, 1)],
    refs: [{ host: GHE, texts: ["octo/smoke#1"] }],
  });
  assert.equal(answer.identities.length, 1, "the tab keeps its saved title");
  assert.notEqual(answer.hosts[0]?.remote?.status, "ok");
  assert.deepEqual(answer.refs, []);
});

void test("a reference no server answers is not known, and nothing says to ask again", async (t) => {
  const two = await start(t);
  const refs = [
    { host: "gone.example.com", texts: ["octo/smoke#12"] },
    { host: GHE, texts: ["no reference", "#12"] },
  ];
  assert.deepEqual(await titles(two, { refs }), {
    identities: [],
    refs: [],
    hosts: [],
    stamps: [],
  });
  for (const body of [
    { prs: "x", refs: [] },
    { prs: [], refs: [{ host: GHE }] },
    { prs: ["not a locator"], refs: [] },
    { refs: [] },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one refusal after the other
    const { status } = await send(two, "/api/lists/identity", body);
    assert.equal(status, 400, JSON.stringify(body));
  }
});

void test("a tab's title and activity name the account the tab is read as", async (t) => {
  const two = await start(t, { withHubot: [DOTCOM] });
  await two.open(DOTCOM);
  const dotcom = slotsOf(two.server)?.phaseOf(DOTCOM);
  assert.ok(dotcom?.phase === "ready");
  const bindings = dotcom.engine.test.sessionIdentities;
  await bindings.rebind({ owner: "octo", repo: "smoke", number: 1 }, { userId: hubot.userId });
  const { account } = two.gh[DOTCOM].identities.contextFor({ userId: hubot.userId });
  const HUBOT = key(DOTCOM, hubot.userId);
  const prs = [two.locator(DOTCOM, 1), two.locator(DOTCOM, 2), two.locator(GHE, 1)];
  const readAs = [[HUBOT], [key(DOTCOM)], [key(GHE)]];
  const titled = await titles(two, { prs });
  const active = await tabActivity(two, prs);
  assert.deepEqual(
    titled.identities.map(({ as }) => as),
    readAs,
  );
  assert.deepEqual(
    active.activity.map(({ as }) => as),
    readAs,
  );
  for (const { stamps } of [titled, active]) {
    assert.deepEqual(
      stamps.map(({ identityKey, revision }) => [identityKey, revision]),
      [
        [HUBOT, account.revision()],
        [key(DOTCOM), two.gh[DOTCOM].account.revision()],
        [key(GHE), two.gh[GHE].account.revision()],
      ],
    );
  }
});

// The finder and the tabs with one server, as before ---------------------------------------------

void test("with one server, a keystroke costs the requests it cost before there were several", async (t) => {
  const opened = ["7 open", "2 session", "1 session"];
  const found = [...opened, "4 search"];
  // As recorded when a search was of the only server; the finder's own list is asked for first.
  for (const withHubot of [[], [DOTCOM]] as const) {
    for (const [scope, qualifier] of [
      [EVERY_PR, ""],
      [`owner:${DOTCOM}/octo`, "user:octo "],
      [`repo:${DOTCOM}/octo/smoke`, "repo:octo/smoke "],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      const two = await start(t, { hosts: [DOTCOM], withHubot });
      const gh = two.gh[DOTCOM];
      t.mock.method(gh.github, "currentRepo", async () => "octo/smoke");
      t.mock.method(gh.github, "listPullRequests", async () => [
        { number: 7, title: "In the folder", updatedAt: "2026-12-04T00:00:00.000Z" },
      ]);
      saveSessions(SAVED.filter(({ host }) => host === DOTCOM));
      const many = page([{ number: 2, hoursAgo: 5 }], { total: 400 });
      finds(gh, page([{ number: 4, hoursAgo: 2 }]), many);
      const shown = (prs: readonly { number: number; source: string }[]): string[] =>
        prs.map(({ number, source }) => `${number} ${source}`);
      const which = `${withHubot.length + 1} accounts, ${scope}`;
      const before = gh.requests().length;
      // oxlint-disable-next-line no-await-in-loop -- as above
      assert.deepEqual(shown((await recents(two)).prs), opened, which);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await gh.idle();
      assert.deepEqual(askedOf(gh, before), [], which);

      const typed = `octocat: is:pr is:open ${qualifier}sort:updated-desc`;
      const yours = `octocat: is:pr is:open ${qualifier}involves:@me sort:updated-desc 100`;
      for (const [q, asked, status, prs] of [
        ["", qualifier === "" ? [yours] : [`${typed} 100`, yours], "skipped", opened],
        ["f", [], "skipped", opened],
        ["fi", [`${typed} fi 25`], "ok", found],
        ["fix", [`${typed} fix 25`], "ok", found],
        ["fix", [], "ok", found],
        ["42", [], "skipped", opened],
      ] as const) {
        const since = gh.requests().length;
        // oxlint-disable-next-line no-await-in-loop -- one keystroke after the other
        const answer = await find(two, q, scope);
        // oxlint-disable-next-line no-await-in-loop -- as above
        await gh.idle();
        assert.deepEqual(askedOf(gh, since), asked, `${which}, "${q}"`);
        assert.deepEqual(shown(answer.prs), prs, `${which}, "${q}"`);
        assert.deepEqual(
          answer.remotes.map(({ host, remote }) => [host, remote.status]),
          [[DOTCOM, status]],
          `${which}, "${q}"`,
        );
      }
    }
  }
});

void test("with one server, tab titles and activity cost the requests they cost before there were several", async (t) => {
  for (const withHubot of [[], [DOTCOM]] as const) {
    const which = `${withHubot.length + 1} accounts`;
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    const two = await start(t, { hosts: [DOTCOM], withHubot });
    const gh = two.gh[DOTCOM];
    // oxlint-disable-next-line no-await-in-loop -- as above
    await two.open(DOTCOM);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await gh.idle();
    const before = gh.requests().length;
    const prs = [two.locator(DOTCOM, 1), two.locator(DOTCOM, 2)];
    // oxlint-disable-next-line no-await-in-loop -- as above
    const titled = await titles(two, { prs });
    // oxlint-disable-next-line no-await-in-loop -- as above
    const known = await titles(two, { refs: [{ host: DOTCOM, texts: ["octo/smoke#3"] }] });
    const asks = new URLSearchParams({ prs: prs.join(","), active: prs[0] ?? "" });
    // oxlint-disable-next-line no-await-in-loop -- as above
    const { activity } = await said<ListsActivityPayload>(send(two, `/api/lists/activity?${asks}`));
    // oxlint-disable-next-line no-await-in-loop -- as above
    await gh.idle();
    // As recorded when both were of the only server: the tabs' titles in one request, the PR the
    // text names in another, and the one that is looked at read at once.
    assert.deepEqual(
      askedOf(gh, before),
      [
        "octocat: PrIdentityFields 1 2",
        "octocat: PrIdentityFields 3",
        "octocat: PurrPullRequestStatus 1",
      ],
      which,
    );
    assert.deepEqual(
      titled.identities.map(({ locator, identity }) => [
        locator,
        identity.title,
        identity.author,
        identity.state,
        identity.headRefOid,
        identity.changedFiles,
        identity.stack,
        identity.ref?.locator,
      ]),
      prs.map((pr, at) => [pr, `PR ${at + 1}`, "author", "OPEN", two.head, 2, null, pr]),
      which,
    );
    assert.equal(titled.hosts[0]?.remote?.status, "ok");
    assert.deepEqual(
      known.refs.map(({ text }) => text),
      ["octo/smoke#3"],
    );
    assert.deepEqual(
      activity.map(({ locator, activity: entry }) => [
        locator,
        entry.title,
        entry.headOid,
        entry.checksOverall,
        entry.prState,
        entry.readyToMerge,
        entry.events,
        entry.ref?.locator,
      ]),
      prs.map((pr, at) => [pr, `PR ${at + 1}`, two.head, "none", "OPEN", true, [], pr]),
      which,
    );
  }
});
