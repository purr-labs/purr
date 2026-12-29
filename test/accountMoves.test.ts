// An account that changes while an answer over several accounts is made, or that another purr
// changed before it: nothing read as one user goes out as another's, and nothing of an account that
// is gone goes out at all. One server, except where two have to wait for each other.

// oxlint-disable-next-line typescript/triple-slash-reference -- the web build's constants, a script no import can name
/// <reference path="../web/src/env.d.ts" />
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type {
  AnswerStamp,
  HostAuthPayload,
  HostsPayload,
  ListsActivityPayload,
  ListsBrowseBody,
  ListsBrowsePayload,
  ListsIdentityPayload,
  ListsRecentPayload,
  ListsSearchPayload,
  PrActingPayload,
  ReviewPayload,
} from "@purr/api-types";

import { AccountChangedError, serializeCredential, type Lease } from "../src/account/account.ts";
import { SecretStoreError } from "../src/account/secrets.ts";
import {
  createInMemorySettingsStore,
  setActive,
  upsertIdentity,
  withoutIdentity,
  type SettingsStore,
} from "../src/account/settings.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { createInMemoryIdentityChoices } from "../src/identityChoices.ts";
import { createSessionBindings, IdentityLoadingError } from "../src/identityContexts.ts";
import { slotsOf } from "../src/server.ts";
import { adoptHosts, currentParts } from "../web/src/lib/hostRevisions.ts";
import { createInMemorySecretStore, ghIdentity } from "./helpers/accountFakes.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeAnswer, FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import {
  HOSTS,
  startTwoEngines,
  type Host,
  type TwoEngines,
  type TwoEnginesOptions,
} from "./helpers/twoEngines.ts";

const [DOTCOM, GHE] = HOSTS;
const SEARCH = "search(query:$q";
const HOUR = 3_600_000;
const hubot = { login: "hubot", userId: "U_hubot" };
const carol = { login: "carol", userId: "U_carol" };
const key = (userId: string, host: Host = DOTCOM): string => `github:${host}:${userId}`;
const OCTOCAT = key("U_octocat");
const HUBOT = key(hubot.userId);
const LATER = "2099-01-01T00:00:00Z";

const page = (
  numbers: readonly number[],
  { cursor, title = "PR" }: { cursor?: string; title?: string } = {},
): string =>
  JSON.stringify({
    data: {
      search: {
        issueCount: cursor === undefined ? numbers.length : 60,
        pageInfo: { hasNextPage: cursor !== undefined, endCursor: cursor ?? null },
        nodes: numbers.map((number) => {
          const at = new Date(Date.now() - (number + 1) * HOUR).toISOString();
          return {
            __typename: "PullRequest",
            number,
            title: `${title} ${number}`,
            repository: { nameWithOwner: "octo/smoke" },
            updatedAt: at,
            createdAt: at,
            commits: { nodes: [] },
          };
        }),
      },
      rateLimit: { cost: 1, remaining: 4900, resetAt: LATER },
    },
  });

const answers = (gh: FakeGitHub, login: string, answer: FakeAnswer): void =>
  gh.respondAlways(SEARCH, answer, { as: login });
const searchedAs = (gh: FakeGitHub): (string | null)[] =>
  gh
    .requests()
    .filter(({ body }: FakeRecordedRequest) => JSON.stringify(body).includes(SEARCH))
    .map(({ login }) => login);

const said = async <T>(asked: Promise<Response>): Promise<T> => {
  const res = await asked;
  const text = await res.text();
  assert.equal(res.status, 200, `${res.url}: ${text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own answer
  return JSON.parse(text) as T;
};
const codeOf = async (res: Response): Promise<unknown[]> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own refusal
  const { code } = (await res.json()) as { code?: string };
  return [res.status, code];
};
const post = (two: TwoEngines, path: string, body: unknown): Promise<Response> =>
  fetch(`${two.base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const askList = (two: TwoEngines, body: Partial<ListsBrowseBody> = {}): Promise<Response> =>
  post(two, "/api/lists/browse", {
    scope: "all",
    filter: "involves",
    state: "open",
    sort: "updated-desc",
    ...body,
  });
const list = (two: TwoEngines, body?: Partial<ListsBrowseBody>): Promise<ListsBrowsePayload> =>
  said(askList(two, body));
const search = (two: TwoEngines, q = "fix the build"): Promise<ListsSearchPayload> =>
  said(post(two, "/api/lists/search", { q, scope: "all" }));
const recents = (two: TwoEngines): Promise<ListsRecentPayload> =>
  said(fetch(`${two.base}/api/lists/recent`));
const titles = (two: TwoEngines, prs: readonly string[]): Promise<ListsIdentityPayload> =>
  said(post(two, "/api/lists/identity", { prs, refs: [] }));
const tabActivity = (two: TwoEngines, prs: readonly string[]): Promise<ListsActivityPayload> =>
  said(fetch(`${two.base}/api/lists/activity?${new URLSearchParams({ prs: prs.join(",") })}`));
const snapshot = (two: TwoEngines): Promise<HostsPayload> => said(fetch(`${two.base}/api/hosts`));
const authOf = ({ hosts }: HostsPayload): HostAuthPayload => {
  const state = hosts[0]?.state;
  assert.ok(state?.phase === "ready");
  return state.auth;
};
const identityIn = (hosts: HostsPayload, identityKey: string) =>
  authOf(hosts).identities.find((identity) => identity.identityKey === identityKey);

const numbersOf = (rows: readonly { number: number }[]): number[] =>
  rows.map(({ number }) => number);
const statusOf = ({ sources }: ListsBrowsePayload, identityKey: string) =>
  sources.find((source) => source.identityKey === identityKey);
const placesIn = ({ next }: ListsBrowsePayload, host: Host = DOTCOM): unknown =>
  next?.[host] === undefined
    ? undefined
    : JSON.parse(Buffer.from(next[host], "base64url").toString("utf8"));

const until = async (holds: () => boolean, what: string): Promise<void> => {
  const deadline = Date.now() + 5_000;
  while (!holds()) {
    assert.ok(Date.now() < deadline, `not in time: ${what}`);
    // oxlint-disable-next-line no-await-in-loop -- waits for what follows by itself
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** Time for an answer that has landed to be read. */
const aMoment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

/** One server with octocat active and `others` stored beside, those in `live` loaded. */
const start = async (
  t: TestContext,
  {
    others = [hubot],
    live = [],
    ...options
  }: TwoEnginesOptions & {
    others?: (typeof hubot)[];
    live?: readonly string[];
  } = {},
): Promise<TwoEngines & { own: FakeGitHub }> => {
  const two = await startTwoEngines(t, {
    hosts: [DOTCOM],
    github: { [DOTCOM]: { others } },
    ...options,
  });
  const own = two.gh[DOTCOM];
  for (const userId of live) {
    // oxlint-disable-next-line no-await-in-loop -- one account after the other
    await own.identities.contextFor({ userId }).account.ready;
  }
  return { ...two, own };
};

/** Whom the default account is signed in as; null while it is not. */
const signedInAs = ({ account }: FakeGitHub): string | null => {
  const state = account.state();
  return state.kind === "signed-in" ? state.principal.userId : null;
};

/** Another purr makes `userId` active: only the shared settings say so. */
const switchElsewhere = ({ account }: FakeGitHub, userId: string): void =>
  account.settings.set(setActive(account.settings.get(), userId));

// Another purr switched the active account ---------------------------------------------------------

/** Every list, each asked once so that its answer is held in memory. */
const lists: Record<string, (two: TwoEngines) => Promise<readonly AnswerStamp[]>> = {
  inbox: async (two) => (await list(two)).stamps,
  everything: async (two) =>
    (await list(two, { filter: "all", scope: `repo:${DOTCOM}/octo/smoke` })).stamps,
  "typed words": async (two) => (await search(two)).stamps,
  "opened before": async (two) => (await recents(two)).stamps,
  titles: async (two) => (await titles(two, [two.locator(DOTCOM)])).stamps,
  activity: async (two) => (await tabActivity(two, [two.locator(DOTCOM)])).stamps,
};

for (const [name, read] of Object.entries(lists)) {
  void test(`${name}: what was read as one user is never another's whom another purr made active`, async (t) => {
    const two = await start(t);
    const { account } = two.own;
    answers(two.own, "octocat", page([88]));
    answers(two.own, hubot.login, page([7]));
    writeStateFile(storageRoot("state", DOTCOM), "octo/smoke", 1, {
      lastInteractionAt: "2026-12-01T00:00:00.000Z",
    });
    const revision = account.revision();
    assert.deepEqual(await read(two), [{ host: DOTCOM, identityKey: OCTOCAT, revision }]);

    switchElsewhere(two.own, hubot.userId);
    // As anything that reads the settings notices it, which loads nobody.
    account.identities();
    for (const stamps of [await read(two), await read(two)]) {
      for (const stamp of stamps) {
        assert.equal(stamp.identityKey === HUBOT, stamp.revision !== revision, stamp.revision);
      }
    }
    // No request had to come for it: a list answered from memory asks nothing of the account.
    await until(() => signedInAs(two.own) === hubot.userId, "the account follows");
    assert.notEqual(account.revision(), revision);
  });
}

void test("the snapshot gives a user the settings name, not loaded yet, no revision of another's", async (t) => {
  const two = await start(t);
  const { account } = two.own;
  answers(two.own, "octocat", page([88]));
  answers(two.own, hubot.login, page([7]));
  await list(two);
  const revision = account.revision();
  // The account's own way to its next user is held, as by a keychain that asks.
  const lease = account.lease.bind(account);
  const held = Promise.withResolvers<void>();
  t.mock.method(account, "lease", async () => {
    await held.promise;
    return await lease();
  });
  switchElsewhere(two.own, hubot.userId);

  const during = await snapshot(two);
  assert.equal(authOf(during).revision, revision);
  assert.equal(authOf(during).login, "octocat");
  assert.equal(identityIn(during, OCTOCAT)?.revision, revision);
  assert.equal(identityIn(during, HUBOT)?.revision, null);
  assert.equal(identityIn(during, HUBOT)?.loading, true);

  // The same list within its cache's lifetime, as the page takes it.
  const warm = await list(two);
  assert.deepEqual(searchedAs(two.own), ["octocat"], "answered from memory");
  assert.deepEqual(numbersOf(warm.rows), [88]);
  assert.deepEqual(warm.rows[0]?.as, [OCTOCAT]);
  assert.deepEqual(warm.stamps, [{ host: DOTCOM, identityKey: OCTOCAT, revision }]);
  assert.equal(statusOf(warm, HUBOT)?.status, "loading");
  assert.ok((statusOf(warm, HUBOT)?.retryAfterMs ?? 0) > 0);
  await adoptHosts(during);
  assert.deepEqual(numbersOf(currentParts(warm.rows, warm.stamps).rows), [88]);

  held.resolve();
  await until(() => signedInAs(two.own) === hubot.userId, "it follows");
  await until(
    () => two.events.events.some(({ name }) => name === "auth-changed"),
    "the pages are told",
  );
  const after = await snapshot(two);
  assert.notEqual(identityIn(after, HUBOT)?.revision, null);
  assert.notEqual(identityIn(after, HUBOT)?.revision, revision);
  assert.equal(identityIn(after, OCTOCAT)?.revision, null, "nobody serves octocat now");
  await adoptHosts(after);
  assert.deepEqual(currentParts(warm.rows, warm.stamps).rows, [], "what was octocat's is out");
  assert.deepEqual(numbersOf((await list(two)).rows), [7]);
});

void test("a tab's acting answer pairs no user with another's revision", async (t) => {
  const two = await start(t);
  const { account } = two.own;
  const revision = account.revision();
  switchElsewhere(two.own, hubot.userId);
  account.identities();
  const acting = await said<PrActingPayload>(
    fetch(`${two.pr[DOTCOM]}/acting`, { headers: { "x-purr-identity": HUBOT } }),
  );
  assert.equal(acting.identityKey, HUBOT);
  assert.equal(acting.revision, account.revision());
  assert.notEqual(acting.revision, revision);
  assert.equal(signedInAs(two.own), hubot.userId);
});

void test("a page that asks only for the snapshot is enough for the account to follow", async (t) => {
  const two = await start(t);
  switchElsewhere(two.own, hubot.userId);
  await snapshot(two);
  await until(() => signedInAs(two.own) === hubot.userId, "the account follows");
});

void test("a new tab is served by the user another purr made active, once loaded", async (t) => {
  const two = await start(t);
  const { account, identities } = two.own;
  const revision = account.revision();
  switchElsewhere(two.own, hubot.userId);
  account.identities();
  const bindings = createSessionBindings(identities, { leave: () => {} });
  const ctx = await bindings.resolve({ owner: "octo", repo: "smoke", number: 1 });
  assert.equal(ctx, identities.default);
  assert.equal(signedInAs(two.own), hubot.userId);
  assert.notEqual(ctx.account.revision(), revision);
});

void test("a user is usable once the account that is to serve them has loaded them", async (t) => {
  const two = await start(t);
  switchElsewhere(two.own, hubot.userId);
  assert.equal(await two.own.identities.usable({ userId: hubot.userId }), true);
  assert.equal(signedInAs(two.own), hubot.userId);
});

void test("what was read stands no more once the settings say otherwise, before anything follows", async (t) => {
  const two = await start(t, { live: [hubot.userId] });
  const { account, identities } = two.own;
  const { settings } = account;
  const both = settings.get();
  const own = identities.readingAs(identities.default);
  const pinned = identities.readingAs(identities.contextFor({ userId: hubot.userId }));
  assert.deepEqual([own.userId, pinned.userId], ["U_octocat", hubot.userId]);
  assert.deepEqual([identities.stands(own), identities.stands(pinned)], [true, true]);

  // Still stored, and its cache is still its own: octocat's rows are octocat's.
  settings.set(setActive(both, hubot.userId));
  assert.equal(identities.stands(own), true);
  assert.equal(identities.servedNow(identities.default), null, "hubot isn't loaded there yet");

  settings.set(withoutIdentity(setActive(both, hubot.userId), "U_octocat"));
  assert.equal(identities.stands(own), false, "octocat is gone");
  settings.set(withoutIdentity(both, hubot.userId));
  assert.equal(identities.stands(pinned), false, "hubot is gone");
  assert.equal(account.revision(), own.revision, "no revision had to say so");
});

void test("what a signed-out account was read as stands no more once another user is active", async (t) => {
  const two = await start(t);
  const { account, identities } = two.own;
  account.ghLogout("octocat");
  account.advance(HOUR);
  await assert.rejects(account.lease());
  assert.equal(signedInAs(two.own), null);
  const reading = identities.readingAs(identities.default);
  assert.equal(reading.userId, "U_octocat");
  assert.equal(identities.stands(reading), true);
  const beside = identities.contextFor({ userId: hubot.userId });
  await beside.account.ready;
  account.ghLogout(hubot.login);
  account.advance(HOUR);
  await assert.rejects(beside.account.lease());
  assert.equal(identities.stands(identities.readingAs(beside)), true, "that it is, may be said");
  switchElsewhere(two.own, hubot.userId);
  assert.equal(account.revision(), reading.revision, "nothing has followed");
  assert.equal(identities.stands(reading), false);
});

void test("the only account another purr put in the place of the one before", async (t) => {
  const two = await start(t);
  const { account } = two.own;
  answers(two.own, "octocat", page([88], { cursor: "OCTO" }));
  answers(two.own, hubot.login, page([7], { cursor: "HUBOT" }));
  const { settings } = account;
  const both = settings.get();
  settings.set(withoutIdentity(both, hubot.userId));
  const first = await list(two);
  assert.deepEqual(numbersOf(first.rows), [88]);
  /** Asks for a page, and has the account replaced while octocat's search is under way. */
  const replacedMeanwhile = async (body: Partial<ListsBrowseBody>): Promise<Response> => {
    const answer = page([88], { cursor: "OCTO" });
    const slow = two.own.respondWhenGated(SEARCH, answer, { as: "octocat" });
    const asked = askList(two, body);
    await slow.reached();
    settings.set(withoutIdentity(setActive(both, hubot.userId), "U_octocat"));
    await snapshot(two);
    await until(() => signedInAs(two.own) === hubot.userId, "the account follows");
    slow.release();
    return await asked;
  };
  assert.deepEqual(await codeOf(await replacedMeanwhile({ next: first.next })), [
    409,
    "list-changed",
  ]);
  settings.set(withoutIdentity(both, hubot.userId));
  await list(two);
  assert.equal(signedInAs(two.own), "U_octocat");
  assert.deepEqual(await said(replacedMeanwhile({ state: "closed" })), {
    rows: [],
    total: 0,
    stamps: [],
    sources: [],
    hosts: [{ host: DOTCOM, status: "loading", retryAfterMs: 1000 }],
  });

  const own = await list(two);
  assert.deepEqual(numbersOf(own.rows), [7]);
  assert.deepEqual(own.stamps, [
    { host: DOTCOM, identityKey: HUBOT, revision: account.revision() },
  ]);
  assert.deepEqual(placesIn(own), { [hubot.userId]: "HUBOT" });
  assert.equal(own.hosts[0]?.remote?.status, "ok");
});

void test("Load more asked for just after the only account was replaced starts over", async (t) => {
  const two = await start(t);
  answers(two.own, "octocat", page([88], { cursor: "OCTO" }));
  answers(two.own, hubot.login, page([7], { cursor: "HUBOT" }));
  const { settings } = two.own.account;
  const both = settings.get();
  settings.set(withoutIdentity(both, hubot.userId));
  const { next } = await list(two);
  settings.set(withoutIdentity(setActive(both, hubot.userId), "U_octocat"));
  assert.deepEqual(await codeOf(await askList(two, { next })), [409, "list-changed"]);
  assert.deepEqual(
    searchedAs(two.own).filter((login) => login === hubot.login),
    [],
  );
});

void test("a search still waiting for its turn as the only account is replaced is asked for again", async (t) => {
  const asks = [
    async (two: TwoEngines, q: string) => {
      const { hosts, stamps } = await list(two, { q });
      return [hosts[0]?.status, stamps];
    },
    async (two: TwoEngines, q: string) => {
      const { remotes, stamps } = await search(two, q);
      return [remotes[0]?.remote.status, stamps];
    },
  ];
  for (const ask of asks) {
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    const two = await start(t);
    const { settings } = two.own.account;
    const both = settings.get();
    settings.set(withoutIdentity(both, hubot.userId));
    const slow = two.own.respondWhenGated(SEARCH, page([88]), { as: "octocat" });
    const running = ask(two, "running");
    // oxlint-disable-next-line no-await-in-loop -- as above
    await slow.reached();
    const waiting = ask(two, "waiting");
    // oxlint-disable-next-line no-await-in-loop -- as above
    await aMoment();
    settings.set(withoutIdentity(setActive(both, hubot.userId), "U_octocat"));
    // oxlint-disable-next-line no-await-in-loop -- as above
    await snapshot(two);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await until(() => signedInAs(two.own) === hubot.userId, "the account follows");
    slow.release();
    // oxlint-disable-next-line no-await-in-loop -- as above
    const answered = await Promise.all([running, waiting]);
    assert.deepEqual(answered, [
      ["loading", []],
      ["loading", []],
    ]);
  }
});

// Another purr's change that ends as it began ------------------------------------------------------

/** Settings that can't be read while `isLost`, as a file another program holds. */
const losable = (settings: SettingsStore) => {
  const lost = { isLost: false };
  const nothing = { mode: "auto" } as const;
  const store: SettingsStore = {
    get: () => (lost.isLost ? { ...nothing } : settings.get()),
    read: () => (lost.isLost ? { kind: "unreadable", data: { ...nothing } } : settings.read()),
    set: (data) => settings.set(data),
  };
  return { store, lost };
};

const passing: Record<string, (settings: SettingsStore, lost: { isLost: boolean }) => () => void> =
  {
    "its account was removed and put back": (settings) => {
      const before = settings.get();
      settings.set({ ...withoutIdentity(before, "U_octocat"), mode: "signed-out" });
      return () => settings.set(before);
    },
    "nobody was active": (settings) => {
      const before = settings.get();
      settings.set({ ...before, mode: "signed-out" });
      return () => settings.set(before);
    },
    "the settings could not be read": (_settings, lost) => {
      lost.isLost = true;
      return () => {
        lost.isLost = false;
      };
    },
  };

for (const [name, begin] of Object.entries(passing)) {
  for (const others of [[hubot], []]) {
    void test(`${others.length + 1} stored: the lists come right by themselves after ${name}`, async (t) => {
      const identities = [{ login: "octocat", userId: "U_octocat" }, ...others].map((one) =>
        ghIdentity(one.login, { userId: one.userId }),
      );
      const { store, lost } = losable(
        createInMemorySettingsStore({
          mode: { source: "gh" },
          activeUserId: "U_octocat",
          identities,
        }),
      );
      const two = await start(t, {
        github: { [DOTCOM]: { others, settings: store } },
        live: others.map(({ userId }) => userId),
      });
      const { account } = two.own;
      answers(two.own, "octocat", page([4, 5]));
      answers(two.own, hubot.login, page([5, 6]));
      const right = others.length > 0 ? [4, 5, 6] : [4, 5];
      assert.deepEqual(numbersOf((await list(two)).rows), right);

      const end = begin(store, lost);
      for (let round = 0; round < 4; round++) {
        // oxlint-disable-next-line no-await-in-loop -- a page asks again and again
        await snapshot(two);
        // oxlint-disable-next-line no-await-in-loop -- as above
        await list(two);
        // oxlint-disable-next-line no-await-in-loop -- as above
        await aMoment();
      }
      end();
      let shown: ListsBrowsePayload;
      let rounds = 0;
      do {
        assert.ok(rounds++ < 60, "it never came right");
        // oxlint-disable-next-line no-await-in-loop -- as above
        await snapshot(two);
        // oxlint-disable-next-line no-await-in-loop -- as above
        shown = await list(two);
        const isRead = others.length === 0 || statusOf(shown, OCTOCAT)?.status === "ok";
        for (const { number, via } of isRead ? [] : shown.rows) {
          assert.ok(number !== 5 || via === undefined, "octocat may see it too");
        }
        // oxlint-disable-next-line no-await-in-loop -- as above
        await new Promise((resolve) => setTimeout(resolve, 5));
      } while (numbersOf(shown.rows).length < right.length);
      assert.deepEqual(numbersOf(shown.rows), right);
      assert.deepEqual(
        shown.stamps.find(({ identityKey }) => identityKey === OCTOCAT),
        { host: DOTCOM, identityKey: OCTOCAT, revision: account.revision() },
      );
      const { login, revision } = authOf(await snapshot(two));
      assert.deepEqual([login, revision], ["octocat", account.revision()]);
    });
  }
}

void test("settings that can't be read for a moment sign nobody out as the servers are asked for", async (t) => {
  const { store, lost } = losable(
    createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat"), ghIdentity("hubot")],
    }),
  );
  const two = await start(t, { github: { [DOTCOM]: { others: [hubot], settings: store } } });
  const revision = two.own.account.revision();
  lost.isLost = true;
  await snapshot(two);
  await aMoment();
  assert.equal(signedInAs(two.own), "U_octocat");
  assert.equal(two.own.account.revision(), revision);
});

// What following takes -----------------------------------------------------------------------------

/** octocat through gh, and hubot whose token the keychain keeps. */
const withKeychain = async (
  t: TestContext,
  live: readonly string[] = [],
  settings?: SettingsStore,
) => {
  const secrets = createInMemorySecretStore();
  const two = await start(t, {
    github: {
      [DOTCOM]: {
        others: [{ ...hubot, source: "app" }, ...(live.includes(carol.userId) ? [carol] : [])],
        secrets,
        settings,
      },
    },
    live,
  });
  answers(two.own, "octocat", page([88]));
  answers(two.own, hubot.login, page([7]));
  return { two, secrets };
};

void test("while the keychain is asked for the next user, the one left is not signed out", async (t) => {
  const { two, secrets } = await withKeychain(t);
  const { account, identities } = two.own;
  await list(two);
  const asked = Promise.withResolvers<void>();
  const allowed = Promise.withResolvers<void>();
  const get = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    asked.resolve();
    await allowed.promise;
    return await get(name);
  };
  switchElsewhere(two.own, hubot.userId);
  await snapshot(two);
  await asked.promise;

  const during = await snapshot(two);
  assert.equal(authOf(during).anyCanAct, true);
  assert.equal(identityIn(during, OCTOCAT)?.status, "available");
  assert.equal(identityIn(during, HUBOT)?.status, "active");
  assert.deepEqual(
    [identityIn(during, HUBOT)?.revision, identityIn(during, HUBOT)?.loading],
    [null, true],
  );
  assert.equal(identities.canActNow("U_octocat", "signed-in"), true, "its queued comments go out");
  const shown = await list(two);
  assert.equal(statusOf(shown, HUBOT)?.status, "loading");
  assert.notEqual(statusOf(shown, OCTOCAT)?.status, "signed-out");
  assert.deepEqual(shown.stamps, []);

  allowed.resolve();
  await until(() => signedInAs(two.own) === hubot.userId, "it follows");
  assert.deepEqual(numbersOf((await list(two)).rows), [7]);
  assert.equal(identityIn(await snapshot(two), HUBOT)?.revision, account.revision());
});

void test("what is held in memory and what another account serves wait for no keychain prompt", async (t) => {
  const { two, secrets } = await withKeychain(t, [carol.userId]);
  answers(two.own, carol.login, page([9]));
  writeStateFile(storageRoot("state", DOTCOM), "octo/smoke", 1, {
    lastInteractionAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal((await recents(two)).prs.length, 1);
  const allowed = Promise.withResolvers<void>();
  const get = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    await allowed.promise;
    return await get(name);
  };
  switchElsewhere(two.own, hubot.userId);
  await snapshot(two);

  const late = new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_500));
  const row = `${two.pr[DOTCOM]}/acting?via=${encodeURIComponent(key(carol.userId))}`;
  const [acting, offered, typed] = await Promise.all([
    Promise.race([said<PrActingPayload>(fetch(row)), late]),
    Promise.race([recents(two), late]),
    Promise.race([search(two), late]),
  ]);
  allowed.resolve();
  assert.equal(acting?.identityKey, key(carol.userId));
  const hosts = [{ host: DOTCOM, status: "loading", retryAfterMs: 1000 }];
  assert.deepEqual(offered, { prs: [], hosts, stamps: [] });
  assert.deepEqual([typed?.prs, typed?.remotes[0]?.remote.status], [[], "loading"]);

  await until(() => signedInAs(two.own) === hubot.userId, "it follows");
  const opened = await recents(two);
  assert.deepEqual([opened.prs.length, opened.stamps[0]?.identityKey], [1, HUBOT]);
});

void test("a user the keychain has nothing for is said to need a sign-in, and the pages are told", async (t) => {
  const { two, secrets } = await withKeychain(t);
  secrets.data.clear();
  switchElsewhere(two.own, hubot.userId);
  await snapshot(two);
  await until(() => two.own.account.identityStatus(hubot.userId) === "needs-sign-in", "it is read");
  await until(
    () => two.events.events.some(({ name }) => name === "auth-changed"),
    "the pages are told",
  );
  assert.equal(identityIn(await snapshot(two), HUBOT)?.status, "needs-sign-in");
});

void test("a switch made here wins over another purr's, whatever is asked while it loads", async (t) => {
  for (const order of ["before", "during"] as const) {
    const asks: ((two: TwoEngines & { own: FakeGitHub }, before: Lease) => Promise<unknown>)[] = [
      snapshot,
      (two) => list(two),
      ({ own }) => own.account.lease(),
      ({ own }, before) => own.account.reportUnauthorized(before, fingerprint("token_octocat")),
    ];
    for (const ask of asks) {
      const secrets = createInMemorySecretStore();
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      const two = await start(t, {
        github: { [DOTCOM]: { others: [hubot, { ...carol, source: "app" }], secrets } },
      });
      for (const login of ["octocat", hubot.login, carol.login]) answers(two.own, login, page([7]));
      const { account } = two.own;
      // oxlint-disable-next-line no-await-in-loop -- as above
      const before = await account.lease();
      // Time for gh to be asked again whom it is signed in as.
      account.advance(HOUR);
      const asked = Promise.withResolvers<void>();
      const allowed = Promise.withResolvers<void>();
      const get = secrets.get.bind(secrets);
      secrets.get = async (name) => {
        asked.resolve();
        // oxlint-disable-next-line no-await-in-loop -- this server's own prompt
        await allowed.promise;
        return await get(name);
      };
      if (order === "before") switchElsewhere(two.own, hubot.userId);
      const switching = account.activateIdentity(carol.userId);
      switching.catch(() => {});
      // oxlint-disable-next-line no-await-in-loop -- as above
      await asked.promise;
      if (order === "during") switchElsewhere(two.own, hubot.userId);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await ask(two, before);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await aMoment();
      allowed.resolve();
      // oxlint-disable-next-line no-await-in-loop -- as above
      assert.equal((await switching).userId, carol.userId, order);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await list(two);
      assert.equal(signedInAs(two.own), carol.userId, order);
      assert.equal(account.settings.get().activeUserId, carol.userId, order);
    }
  }
});

void test("nothing goes out as a user another purr removed while a switch made here loads", async (t) => {
  const { two, secrets } = await withKeychain(t);
  const { account } = two.own;
  const { settings } = account;
  const asked = Promise.withResolvers<void>();
  const allowed = Promise.withResolvers<void>();
  const get = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    asked.resolve();
    await allowed.promise;
    return await get(name);
  };
  const switching = account.activateIdentity(hubot.userId);
  await asked.promise;
  settings.set({ ...withoutIdentity(settings.get(), "U_octocat"), mode: "signed-out" });
  const leased = account.lease().then(({ principal }) => principal?.userId, String);
  const first = await Promise.race([leased, aMoment()]);
  allowed.resolve();
  assert.match(first ?? "", /Error/);
  assert.equal((await switching).userId, hubot.userId);
  assert.equal((await account.lease()).principal?.userId, hubot.userId);
});

/** How another purr can sign octocat in again: what the entry becomes, and what then has the token. */
const signInsAgain = {
  gh: { source: "gh", ghAccount: "octocat" },
  token: { source: "token", ghAccount: undefined },
  app: { source: "app", ghAccount: undefined },
} as const;
const AGAIN = "token_octocat_again";

/** octocat served and read, and a switch made here to hubot whose keychain read is held. */
const switchingAway = async (t: TestContext, store?: SettingsStore) => {
  const { two, secrets } = await withKeychain(t, [], store);
  const { account } = two.own;
  await list(two);
  const prior = await account.lease();
  const asked = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<string | null>();
  const get = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    if (!name.endsWith(hubot.userId)) return await get(name);
    asked.resolve();
    return await answered.promise;
  };
  const switching = account.activateIdentity(hubot.userId);
  switching.catch(() => {});
  await asked.promise;
  /** Another purr signs octocat in again, by `kind`. */
  const signInAgainBy = async (kind: keyof typeof signInsAgain): Promise<void> => {
    if (kind === "gh") {
      account.switchTo(AGAIN, { id: "U_octocat", login: "octocat" });
    } else {
      const pair = { accessToken: AGAIN, refreshToken: "refresh_again", clientId: "client_purr" };
      const stored = kind === "app" ? serializeCredential({ ...pair, expiresAt: 4e15 }) : AGAIN;
      await secrets.set(`${DOTCOM}:U_octocat`, stored);
      const principal = { host: DOTCOM, userId: "U_octocat", login: "octocat" };
      account.fingerprints.set(fingerprint(AGAIN), principal);
    }
    const { settings } = account;
    const saved = settings.get();
    // One entry has no time of its sign-in, as those written before it was kept: its source tells.
    const credentialAt = kind === "token" ? undefined : "again";
    settings.set({
      ...saved,
      mode: { source: signInsAgain[kind].source },
      identities: saved.identities?.map((one) =>
        one.userId === "U_octocat" ? { ...one, ...signInsAgain[kind], credentialAt } : one,
      ),
    });
  };
  return {
    two,
    prior,
    switching,
    signInAgainBy,
    allow: () => answered.resolve("token_hubot"),
    refuse: () => answered.reject(new SecretStoreError("keychain access refused")),
  };
};

void test("a sign-in another purr replaced is served no more while a switch made here loads", async (t) => {
  for (const kind of ["gh", "token", "app"] as const) {
    for (const ends of ["switched", "refused"] as const) {
      const which = `${kind}, ${ends}`;
      // oxlint-disable-next-line no-await-in-loop -- one server after the other
      const { two, prior, switching, signInAgainBy, allow, refuse } = await switchingAway(t);
      const { account } = two.own;
      // oxlint-disable-next-line no-await-in-loop -- as above
      await signInAgainBy(kind);
      for (const _ of [1, 2]) {
        // oxlint-disable-next-line no-await-in-loop -- as above
        await assert.rejects(account.lease(), AccountChangedError, which);
      }
      assert.equal(account.isCurrent(prior), false, which);
      assert.equal(account.identityStatus("U_octocat"), "active", `${which}: it isn't signed out`);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const during = await list(two);
      assert.deepEqual([during.rows, during.stamps], [[], []], which);
      assert.equal(statusOf(during, OCTOCAT)?.status, "loading", which);

      if (ends === "switched") {
        allow();
        // oxlint-disable-next-line no-await-in-loop -- as above
        assert.equal((await switching).userId, hubot.userId, which);
        assert.equal(signedInAs(two.own), hubot.userId, which);
        assert.equal(account.settings.get().activeUserId, hubot.userId, which);
      } else {
        refuse();
        // oxlint-disable-next-line no-await-in-loop -- as above
        await assert.rejects(switching, which);
        // oxlint-disable-next-line no-await-in-loop -- as above
        const lease = await account.lease();
        assert.equal(lease.principal?.userId, "U_octocat", which);
        assert.equal(lease.authorize(`https://api.${DOTCOM}/graphql`), AGAIN, which);
      }
      // What was left then does not count against a later choice.
      // oxlint-disable-next-line no-await-in-loop -- as above
      if (ends === "switched") await account.activateIdentity("U_octocat");
      // oxlint-disable-next-line no-await-in-loop -- as above
      await account.removeIdentity("U_octocat");
      assert.equal(account.storedUserId() === "U_octocat", false, which);
    }
  }
});

void test("what was read by a sign-in that is replaced meanwhile does not go out", async (t) => {
  const { two, signInAgainBy, allow, switching } = await switchingAway(t);
  const { account, identities } = two.own;
  const reading = identities.readingAs(identities.default);
  assert.equal(identities.stands(reading), true, "a switch that loads takes nothing back");
  const slow = two.own.respondWhenGated(SEARCH, page([88]), { as: "octocat" });
  const asked = list(two, { state: "closed" });
  await slow.reached();
  await signInAgainBy("token");
  assert.equal(account.revision(), reading.revision, "nothing has asked since");
  assert.equal(identities.stands(reading), false);
  slow.release();
  const { rows, stamps, next } = await asked;
  assert.deepEqual([rows, stamps, next], [[], [], undefined]);
  allow();
  await switching;
});

void test("a sign-in that was gone for a moment is loaded again when the switch made here fails", async (t) => {
  const { two, switching, refuse } = await switchingAway(t);
  const { account } = two.own;
  const { settings } = account;
  const saved = settings.get();
  settings.set({ mode: "signed-out" });
  await assert.rejects(account.lease(), AccountChangedError);
  settings.set(saved);
  refuse();
  await assert.rejects(switching);
  assert.equal((await account.lease()).principal?.userId, "U_octocat");
});

void test("settings that can't be read for a moment take no sign-in away while a switch made here loads", async (t) => {
  const asks: ((two: TwoEngines & { own: FakeGitHub }, prior: Lease) => Promise<unknown>)[] = [
    snapshot,
    (two) => list(two),
    ({ own }) => own.account.lease(),
    ({ own }, prior) => own.account.reportUnauthorized(prior, fingerprint("token_octocat")),
  ];
  for (const ask of asks) {
    const { store, lost } = losable(
      createInMemorySettingsStore({
        mode: { source: "gh" },
        activeUserId: "U_octocat",
        identities: [
          ghIdentity("octocat"),
          ghIdentity("hubot", { source: "app", ghAccount: undefined }),
        ],
      }),
    );
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    const { two, prior, switching, allow } = await switchingAway(t, store);
    const { account, identities } = two.own;
    const reading = identities.readingAs(identities.default);
    lost.isLost = true;
    // oxlint-disable-next-line no-await-in-loop -- as above
    await ask(two, prior);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await aMoment();
    assert.equal(identities.stands(reading), true);
    lost.isLost = false;
    assert.equal(signedInAs(two.own), "U_octocat");
    assert.equal(account.isCurrent(prior), true);
    // oxlint-disable-next-line no-await-in-loop -- as above
    assert.equal((await account.lease()).principal?.userId, "U_octocat");
    // oxlint-disable-next-line no-await-in-loop -- as above
    assert.deepEqual(numbersOf((await list(two)).rows), [88]);
    allow();
    // oxlint-disable-next-line no-await-in-loop -- as above
    assert.equal((await switching).userId, hubot.userId);
  }
});

void test("a removal made here goes through when the sign-in that is left was replaced", async (t) => {
  const { two, secrets } = await withKeychain(t);
  const { account } = two.own;
  const asked = Promise.withResolvers<void>();
  const allowed = Promise.withResolvers<void>();
  const get = secrets.get.bind(secrets);
  secrets.get = async (name) => {
    asked.resolve();
    await allowed.promise;
    return await get(name);
  };
  const removing = account.removeIdentity("U_octocat");
  await asked.promise;
  const { settings } = account;
  const saved = settings.get();
  settings.set({
    ...saved,
    identities: saved.identities?.map((one) =>
      one.userId === "U_octocat" ? { ...one, credentialAt: "again" } : one,
    ),
  });
  await assert.rejects(account.lease(), AccountChangedError);
  allowed.resolve();
  await removing;
  assert.equal((await account.lease()).principal?.userId, hubot.userId);
  assert.deepEqual(
    settings.get().identities?.map(({ userId }) => userId),
    [hubot.userId],
  );
});

void test("a token that can't be refreshed does not keep the account from the next user", async (t) => {
  const secrets = createInMemorySecretStore();
  secrets.data.set(
    `${DOTCOM}:U_octocat`,
    serializeCredential({
      accessToken: "token_octocat",
      refreshToken: "refresh_octocat",
      expiresAt: 100 * HOUR,
      clientId: "client_purr",
    }),
  );
  let refreshes = 0;
  const two = await start(t, {
    github: {
      [DOTCOM]: {
        others: [hubot],
        secrets,
        clientId: "client_purr",
        settings: createInMemorySettingsStore({
          mode: { source: "app" },
          activeUserId: "U_octocat",
          identities: [
            ghIdentity("octocat", { source: "app", ghAccount: undefined }),
            ghIdentity("hubot"),
          ],
        }),
        fetch: async () => {
          refreshes++;
          return new Response("down", { status: 503 });
        },
      },
    },
  });
  const { account } = two.own;
  assert.equal(signedInAs(two.own), "U_octocat");
  const revision = account.revision();
  account.advance(200 * HOUR);
  switchElsewhere(two.own, hubot.userId);
  const acting = await said<PrActingPayload>(
    fetch(`${two.pr[DOTCOM]}/acting`, { headers: { "x-purr-identity": HUBOT } }),
  );
  assert.equal(signedInAs(two.own), hubot.userId);
  assert.deepEqual([acting.identityKey, acting.revision], [HUBOT, account.revision()]);
  assert.notEqual(acting.revision, revision);
  assert.equal(refreshes, 0);
});

void test("a tab whose account could not follow yet is asked for again", async (t) => {
  const two = await start(t);
  switchElsewhere(two.own, hubot.userId);
  t.mock.method(two.own.account, "lease", async () => {
    throw new Error("not now");
  });
  // Bound to no one yet, then named by the page.
  const acting = `${two.pr[DOTCOM]}/acting`;
  assert.deepEqual(await codeOf(await fetch(acting)), [503, "identity-loading"]);
  const named = await fetch(acting, { headers: { "x-purr-identity": HUBOT } });
  assert.deepEqual(await codeOf(named), [503, "identity-loading"]);
  await assert.rejects(two.own.identities.usable(hubot), IdentityLoadingError);
  const bindings = createSessionBindings(two.own.identities, { leave: () => {} });
  const opened = bindings.resolve({ owner: "octo", repo: "smoke", number: 1 });
  await assert.rejects(opened, IdentityLoadingError);
});

void test("an account beside the default follows its user's new sign-in too", async (t) => {
  const two = await start(t, { live: [hubot.userId] });
  answers(two.own, "octocat", page([88]));
  answers(two.own, hubot.login, page([7]));
  const { account } = two.own.identities.contextFor({ userId: hubot.userId });
  await account.reportUnauthorized(await account.lease(), fingerprint("token_hubot"));
  assert.equal(statusOf(await list(two), HUBOT)?.status, "signed-out");
  two.own.account.switchTo("token_hubot_2", { id: hubot.userId, login: hubot.login });
  const { settings } = two.own.account;
  const saved = settings.get();
  settings.set({
    ...saved,
    identities: saved.identities?.map((one) =>
      one.userId === hubot.userId ? { ...one, credentialAt: "later" } : one,
    ),
  });
  assert.equal(statusOf(await list(two), HUBOT)?.status, "loading");
  await until(() => account.state().kind === "signed-in", "it follows");
  assert.deepEqual(numbersOf((await list(two)).rows), [7, 88]);
});

void test("where nothing changed elsewhere, nothing is read to follow, also after a refused keychain", async (t) => {
  const { two, secrets } = await withKeychain(t);
  const { account, identities } = two.own;
  secrets.get = async () => {
    throw new SecretStoreError("keychain access refused");
  };
  await identities.contextFor({ userId: hubot.userId }).account.ready;
  await list(two);
  await snapshot(two);
  await two.own.idle();
  const reads = () => ({
    gh: account.ghReads.length,
    keychain: account.secretReads(),
    github: two.own.requests().length,
  });
  const before = reads();
  for (let round = 0; round < 3; round++) {
    // oxlint-disable-next-line no-await-in-loop -- a page asks again and again
    await snapshot(two);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await list(two);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await aMoment();
  }
  assert.deepEqual(reads(), before);
});

for (const [who, reader] of [
  ["the active user", { login: "octocat", userId: "U_octocat" }],
  ["a user beside them", hubot],
] as const) {
  void test(`${who} signed in again by another purr with GitHub out of reach: the pull request stays readable, and a queued comment is posted once`, async (t) => {
    let isOffline = false;
    const two = await start(t, {
      github: {
        [DOTCOM]: {
          others: [hubot],
          fetchViewer: async () => {
            if (isOffline) throw new GitHubNetworkError("offline");
            return { id: reader.userId, login: reader.login };
          },
        },
      },
    });
    const { own } = two;
    const added = { data: { addComment: { commentEdge: { node: { id: "IC_new" } } } } };
    own.respondAlways("addComment(", JSON.stringify(added));
    const posts = () =>
      own.requests().filter(({ body }) => JSON.stringify(body ?? "").includes("addComment("));
    const named = { "X-Purr-Identity": key(reader.userId) };
    const read = (tail: string) => fetch(`${two.pr[DOTCOM]}/${tail}`, { headers: named });
    const shown = async (): Promise<string[]> => {
      const { conversation } = await said<ReviewPayload>(read("review"));
      return conversation.map(({ body }) => body);
    };
    const opened = await read("session");
    assert.equal(opened.status, 200, await opened.text());
    assert.deepEqual(await shown(), []);

    const unplug = (): void => {
      isOffline = true;
      own.engine.unplug(true);
      own.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
    };
    const plugIn = (): void => {
      isOffline = false;
      own.engine.unplug(false);
      own.connectivity.reportGitHubSuccess();
    };
    unplug();
    const queued = await fetch(`${two.pr[DOTCOM]}/review/conversation`, {
      method: "POST",
      headers: {
        ...named,
        "content-type": "application/json",
        "X-Purr-Account": opened.headers.get("X-Purr-Account") ?? "",
      },
      body: JSON.stringify({ body: "written offline" }),
    });
    assert.equal(queued.status, 200, await queued.text());

    const token = `token_${reader.login}_again`;
    two.allowToken(DOTCOM, token);
    own.account.switchTo(token, { id: reader.userId, login: reader.login });
    const { settings } = own.account;
    const saved = settings.get();
    settings.set({
      ...saved,
      identities: saved.identities?.map((one) =>
        one.userId === reader.userId ? { ...one, credentialAt: "again" } : one,
      ),
    });
    const again = await read("session");
    assert.equal(again.status, 200, await again.text());
    assert.deepEqual(await shown(), ["written offline"]);
    assert.deepEqual(posts(), []);

    own.account.advance(60_001);
    plugIn();
    await own.identities.contextFor({ userId: reader.userId }).account.lease();
    await until(() => posts().length > 0, "it is posted");
    await own.idle();
    // Every time GitHub can be reached again, what is queued is sent.
    unplug();
    plugIn();
    await aMoment();
    await own.idle();
    assert.deepEqual(
      posts().map(({ login, authFingerprint }) => [login, authFingerprint]),
      [[reader.login, fingerprint(token)]],
    );
  });
}

// An account changed while the others were read -----------------------------------------------------

/**
 * hubot has answered and octocat's search is held: both have PR 5, only hubot 6, only octocat 4.
 * hubot's copy of PR 5 is titled as only hubot reads it.
 */
const held = async (t: TestContext, options: TwoEnginesOptions = {}) => {
  const two = await start(t, { live: [hubot.userId], ...options });
  const landed = Promise.withResolvers<void>();
  answers(two.own, hubot.login, () => {
    landed.resolve();
    return page([5, 6], { cursor: "HUBOT", title: "as hubot" });
  });
  const slow = two.own.respondWhenGated(SEARCH, page([4, 5], { title: "as octocat" }), {
    as: "octocat",
  });
  return { two, slow, landed: landed.promise };
};

/** What the page is without hubot, as if it had never been there. */
const withoutHubot = (answer: ListsBrowsePayload): void => {
  assert.deepEqual(numbersOf(answer.rows), [4, 5]);
  assert.deepEqual(
    answer.rows.map(({ title, as, via }) => [title, as, via]),
    [
      ["as octocat 4", [OCTOCAT], [OCTOCAT]],
      ["as octocat 5", [OCTOCAT], [OCTOCAT]],
    ],
  );
  assert.equal(answer.total, 2);
  assert.equal(answer.next?.[DOTCOM], undefined);
  assert.equal(statusOf(answer, HUBOT), undefined);
  assert.deepEqual(
    answer.stamps.filter(({ host }) => host === DOTCOM).map(({ identityKey }) => identityKey),
    [OCTOCAT],
  );
};

void test("an account removed while another is read leaves nothing in the page", async (t) => {
  const { two, slow, landed } = await held(t);
  const asked = list(two);
  await Promise.all([slow.reached(), landed]);
  await aMoment();
  await two.own.account.removeIdentity(hubot.userId);
  assert.equal(identityIn(await snapshot(two), HUBOT), undefined);
  slow.release();
  withoutHubot(await asked);
});

void test("an account removed while the viewer is looked up leaves nothing in the page", async (t) => {
  const { two, slow, landed } = await held(t);
  const viewer = two.own.respondWhenGated(
    "viewer { id login }",
    JSON.stringify({ data: { viewer: { id: "U_octocat", login: "octocat" } } }),
  );
  slow.release();
  const asked = list(two);
  await Promise.all([viewer.reached(), landed]);
  await two.own.account.removeIdentity(hubot.userId);
  viewer.release();
  withoutHubot(await asked);
});

void test("an account removed while another server is read leaves nothing in the page", async (t) => {
  const { two, slow, landed } = await held(t, { hosts: HOSTS });
  slow.release();
  const other = two.gh[GHE].respondWhenGated(SEARCH, page([]));
  const asked = list(two);
  await Promise.all([other.reached(), landed]);
  await two.own.idle();
  await aMoment();
  await two.own.account.removeIdentity(hubot.userId);
  other.release();
  withoutHubot(await asked);
});

/** hubot is refused and signed in again: the same user, under another revision. */
const signInAgain = async (gh: FakeGitHub): Promise<void> => {
  const { account } = gh.identities.contextFor({ userId: hubot.userId });
  await account.reportUnauthorized(await account.lease(), fingerprint("token_hubot"));
  gh.account.switchTo("token_hubot_2", { id: hubot.userId, login: hubot.login });
  gh.account.switchTo("token_octocat", { id: "U_octocat", login: "octocat" });
  gh.account.advance(60_001);
  await account.lease();
  assert.equal(account.state().kind, "signed-in");
};

void test("a row says who sees it only when everyone stored by then was asked", async (t) => {
  const two = await start(t, { others: [hubot, carol], live: [hubot.userId] });
  const { settings } = two.own.account;
  const all = settings.get();
  settings.set(withoutIdentity(all, carol.userId));
  answers(two.own, hubot.login, page([5]));
  answers(two.own, "octocat", page([5]));
  assert.deepEqual((await list(two)).rows[0]?.via, [OCTOCAT, HUBOT]);
  const slow = two.own.respondWhenGated(SEARCH, page([5]), { as: "octocat" });
  const asked = list(two, { state: "closed" });
  await slow.reached();
  settings.set(all);
  slow.release();
  const [row] = (await asked).rows;
  assert.deepEqual([row?.as, row?.via], [[OCTOCAT, HUBOT], undefined]);
});

void test("an account signed in again while another is read is asked again", async (t) => {
  const { two, slow, landed } = await held(t);
  const asked = list(two);
  await Promise.all([slow.reached(), landed]);
  await aMoment();
  await signInAgain(two.own);
  slow.release();
  const answer = await asked;
  assert.deepEqual(
    answer.rows.map(({ title, as, via }) => [title, as, via]),
    [
      ["as octocat 4", [OCTOCAT], undefined],
      ["as octocat 5", [OCTOCAT], undefined],
    ],
    "whose else they are isn't known",
  );
  assert.deepEqual(statusOf(answer, HUBOT), {
    identityKey: HUBOT,
    status: "loading",
    retryAfterMs: 1000,
  });
  assert.deepEqual(
    answer.stamps.map(({ identityKey }) => identityKey),
    [OCTOCAT],
  );
  assert.equal(placesIn(answer), undefined);
});

void test("Load more: an account that changed keeps its place, one that is gone does not", async (t) => {
  for (const change of ["signs in again", "removed"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    const two = await start(t, { live: [hubot.userId] });
    answers(two.own, "octocat", page([1], { cursor: "OCTO" }));
    answers(two.own, hubot.login, page([2], { cursor: "HUBOT" }));
    // oxlint-disable-next-line no-await-in-loop -- as above
    const { next } = await list(two);
    const slow = two.own.respondWhenGated(SEARCH, page([3], { cursor: "OCTO 2" }), {
      as: "octocat",
    });
    const more = list(two, { next });
    // oxlint-disable-next-line no-await-in-loop -- as above
    await slow.reached();
    // oxlint-disable-next-line no-await-in-loop -- as above
    await until(() => searchedAs(two.own).length === 4, "both are asked");
    // oxlint-disable-next-line no-await-in-loop -- as above
    await aMoment();
    if (change === "removed") {
      // oxlint-disable-next-line no-await-in-loop -- as above
      await two.own.account.removeIdentity(hubot.userId);
    } else {
      // oxlint-disable-next-line no-await-in-loop -- as above
      await signInAgain(two.own);
    }
    slow.release();
    // oxlint-disable-next-line no-await-in-loop -- as above
    const answer = await more;
    assert.deepEqual(numbersOf(answer.rows), [3], change);
    assert.deepEqual(
      placesIn(answer),
      { U_octocat: "OCTO 2", ...(change === "removed" ? {} : { [hubot.userId]: "HUBOT" }) },
      change,
    );
  }
});

void test("search, recents and titles leave out an account that changed as another server was read", async (t) => {
  type Part = { rows: readonly { host?: string }[]; stamps: readonly AnswerStamp[] };
  type Said = Part & { status?: string; retryAfterMs?: number };
  const joins: Record<string, (two: TwoEngines) => Promise<Said>> = {
    search: async (two) => {
      const { prs: rows, remotes, stamps } = await search(two);
      return { rows, stamps, ...remotes[0]?.remote };
    },
    recents: async (two) => {
      const { prs: rows, hosts, stamps } = await recents(two);
      return { rows, stamps, ...hosts[0] };
    },
    identity: async (two) => {
      const prs = HOSTS.map((host) => two.locator(host));
      const { identities: rows, hosts, stamps } = await titles(two, prs);
      return { rows, stamps, ...hosts[0] };
    },
  };
  for (const [method, ask] of Object.entries(joins)) {
    // oxlint-disable-next-line no-await-in-loop -- one pair of servers after the other
    const two = await start(t, { hosts: HOSTS });
    answers(two.own, "octocat", page([88]));
    two.gh[GHE].respondAlways(SEARCH, page([9]));
    for (const host of HOSTS) {
      writeStateFile(storageRoot("state", host), "octo/smoke", 1, {
        lastInteractionAt: "2026-12-01T00:00:00.000Z",
      });
    }
    const ghe = slotsOf(two.server)?.phaseOf(GHE);
    assert.ok(ghe?.phase === "ready");
    const { engine } = ghe;
    assert.ok(method === "search" || method === "recents" || method === "identity");
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = Reflect.get(engine, method).bind(engine);
    t.mock.method(engine, method, async (...args: unknown[]) => {
      reached.resolve();
      await release.promise;
      return await Reflect.apply(read, engine, args);
    });
    const asked = ask(two);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await reached.promise;
    // oxlint-disable-next-line no-await-in-loop -- as above
    await two.own.idle();
    // oxlint-disable-next-line no-await-in-loop -- as above
    await aMoment();
    // oxlint-disable-next-line no-await-in-loop -- as above
    await two.own.account.activateIdentity(hubot.userId);
    release.resolve();
    // oxlint-disable-next-line no-await-in-loop -- as above
    const { rows, stamps, status, retryAfterMs } = await asked;
    assert.deepEqual(new Set(rows.map(({ host }) => host)), new Set([GHE]), method);
    assert.deepEqual(
      stamps.map(({ host }) => host),
      [GHE],
      method,
    );
    assert.deepEqual([status, retryAfterMs], ["loading", 1000], method);
  }
});

// Load more ----------------------------------------------------------------------------------------

/** octocat's first page of everything in octo/smoke, which hubot can list too. */
const everything = async (t: TestContext) => {
  const choices = createInMemoryIdentityChoices();
  const two = await start(t, {
    others: [hubot, carol],
    live: [hubot.userId, carol.userId],
    engine: () => ({ identityChoices: () => choices }),
  });
  const answersOf = (login: string, first: number) =>
    answers(two.own, login, (request) =>
      JSON.stringify(request.body).includes(`${login} place`)
        ? page([first + 1])
        : page([first], { cursor: `${login} place` }),
    );
  answersOf("octocat", 10);
  answersOf(hubot.login, 20);
  const body = { filter: "all", scope: `repo:${DOTCOM}/octo/smoke` } as const;
  const first = await list(two, body);
  assert.deepEqual(numbersOf(first.rows), [10]);
  assert.deepEqual(placesIn(first), { U_octocat: "octocat place" });
  return { two, choices, body, next: first.next };
};

void test("Load more of All goes on as the account it began with, whatever is remembered since", async (t) => {
  const { two, choices, body, next } = await everything(t);
  choices.remember("octo", "smoke", "repo", hubot.userId);
  const more = await list(two, { ...body, next });
  assert.deepEqual(numbersOf(more.rows), [11]);
  assert.deepEqual(more.rows[0]?.as, [OCTOCAT]);
  assert.equal(statusOf(more, OCTOCAT)?.status, "ok");
  assert.equal(statusOf(more, HUBOT)?.status, "unselected");
  assert.deepEqual(searchedAs(two.own), ["octocat", "octocat"]);
  assert.deepEqual(
    numbersOf((await list(two, body)).rows),
    [20],
    "a first page goes by the choice",
  );
});

void test("Load more starts over when the account it began with can't go on", async (t) => {
  const { two, body, next } = await everything(t);
  // Another filter's place: the one it names has none.
  assert.deepEqual(await codeOf(await askList(two, { ...body, identities: [HUBOT], next })), [
    409,
    "list-changed",
  ]);
  const slow = two.own.respondWhenGated(SEARCH, page([11]), { as: "octocat" });
  const more = askList(two, { ...body, next });
  await slow.reached();
  await two.own.account.removeIdentity("U_octocat");
  slow.release();
  assert.deepEqual(await codeOf(await more), [409, "list-changed"], "it went as it was read");
  assert.deepEqual(await codeOf(await askList(two, { ...body, next })), [409, "list-changed"]);
});

// Any order of it all -----------------------------------------------------------------------------

/** Numbers from 0 up to 1, the same for the same `seed`. */
const randomFrom = (seed: number): (() => number) => {
  let state = seed;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
};

const octocat = { login: "octocat", userId: "U_octocat" };
const everyone = [octocat, hubot, carol];
/** What each of them finds: a pull request of their own, and one all of them see. */
const OWN: Readonly<Record<string, number>> = { octocat: 1, hubot: 2, carol: 3 };
const SHARED = 9;
const SCHEDULES = 12;

/**
 * One server whose accounts another purr, its keychain and GitHub's answers move in an order
 * `seed` gives, while a page asks for lists, further pages, searches and the accounts. Each answer
 * is looked at as it is put together: that is what the settings and the accounts are held against.
 */
const anyOrder = async (t: TestContext, seed: number): Promise<void> => {
  const random = randomFrom(seed);
  const below = (count: number): number => Math.floor(random() * count);
  const secrets = createInMemorySecretStore();
  const identities = [
    ghIdentity("octocat"),
    ghIdentity("hubot", { source: "app", ghAccount: undefined }),
    ghIdentity("carol"),
  ];
  const saved = new Map(identities.map((one) => [one.userId, one]));
  // Some begin with one account, whose lists take a way of their own.
  const begins = seed % 3 === 0 ? identities.slice(0, 1) : identities;
  const { store, lost } = losable(
    createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: octocat.userId,
      identities: begins,
    }),
  );
  const two = await start(t, {
    github: {
      [DOTCOM]: { others: [{ ...hubot, source: "app" }, carol], secrets, settings: store },
    },
    live: begins.slice(1).map(({ userId }) => userId),
  });
  const { own } = two;
  const found = (login: string): string =>
    page([OWN[login] ?? 0, SHARED], { cursor: `${login} place`, title: `as ${login}` });
  for (const { login } of everyone) answers(own, login, found(login));

  const slot = slotsOf(two.server)?.phaseOf(DOTCOM);
  assert.ok(slot?.phase === "ready");
  const { engine } = slot;
  const where = `seed ${seed}`;
  const stored = (): string[] => (store.get().identities ?? []).map(({ userId }) => userId);
  /** Whose the revision is, of the accounts live now. */
  const servedAt = (revision: string): string | null | undefined => {
    const ctx = own.identities.live().find(({ account }) => account.revision() === revision);
    return ctx && own.identities.readingAs(ctx).userId;
  };
  const checkRead = (
    rows: readonly {
      title?: string;
      number?: number;
      as?: readonly string[];
      via?: readonly string[];
    }[],
    stamps: readonly AnswerStamp[],
  ): void => {
    for (const { identityKey, revision } of stamps) {
      const user = everyone.find(({ userId }) => key(userId) === identityKey);
      if (user === undefined) {
        assert.deepEqual([identityKey, servedAt(revision)], [null, null], `${where}: of nobody`);
        continue;
      }
      assert.equal(servedAt(revision), user.userId, `${where}: the revision is another's`);
      if (!lost.isLost)
        assert.ok(stored().includes(user.userId), `${where}: ${user.login} is gone`);
    }
    const stamped = stamps.map(({ identityKey }) => identityKey);
    for (const { title, number, as, via } of rows) {
      const reader = everyone.find(({ login }) => title === `as ${login} ${number}`);
      assert.ok(reader, `${where}: whose ${title} is`);
      assert.ok((as ?? stamped).includes(key(reader.userId)), `${where}: ${title} is another's`);
      for (const one of as ?? []) assert.ok(stamped.includes(one), `${where}: ${one} has no stamp`);
      if (number === SHARED && via !== undefined && !lost.isLost) {
        assert.equal(via.length, stored().length, `${where}: everyone stored sees it`);
      }
    }
  };
  const browse = engine.browse.bind(engine);
  const find = engine.search.bind(engine);
  const say = engine.snapshot.bind(engine);
  t.mock.method(engine, "browse", async (...args: Parameters<typeof browse>) => {
    const read = await browse(...args);
    return () => {
      const answer = read();
      if (answer === null) return null;
      checkRead(answer.rows, answer.stamps);
      const out = answer.sources.filter(({ status }) => status === "signed-out");
      assert.ok(lost.isLost || out.length === 0, `${where}: nobody has to sign in`);
      return answer;
    };
  });
  t.mock.method(engine, "search", async (...args: Parameters<typeof find>) => {
    const read = await find(...args);
    return () => {
      const answer = read();
      if (answer !== null) checkRead(answer.prs, answer.stamps);
      return answer;
    };
  });
  t.mock.method(engine, "snapshot", () => {
    const answer = say();
    for (const { identityKey, status, revision, loading } of answer.auth.identities) {
      assert.notEqual(status, "needs-sign-in", `${where}: nobody has to sign in`);
      if (revision === null || loading) continue;
      assert.equal(key(servedAt(revision) ?? ""), identityKey, `${where}: another's revision`);
    }
    return answer;
  });

  const asked: Promise<unknown>[] = [];
  const waits: (() => void)[] = [];
  let next: Record<string, string> | undefined;
  const get = secrets.get.bind(secrets);
  let prompt: Promise<void> | null = null;
  secrets.get = async (name) => {
    await prompt;
    return await get(name);
  };
  const isOk = async (res: Response, ...statuses: number[]): Promise<void> => {
    const text = await res.text();
    assert.ok([200, ...statuses].includes(res.status), `${where}: ${res.status} ${text}`);
  };
  const actsAs = async (asking: Promise<Response>): Promise<void> => {
    const res = await asking;
    // 401: another purr may have signed everyone out.
    if (res.status !== 200) return await isOk(res, 401, 409, 503);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own answer
    const { identityKey, revision } = (await res.json()) as PrActingPayload;
    // The answer is a while old: its revision may be nobody's by now, or somebody's since.
    const served = servedAt(revision) ?? null;
    if (served !== null && identityKey !== null)
      assert.equal(key(served), identityKey, `${where}: a tab is another's`);
  };
  const states = ["open", "closed"] as const;
  const steps: (() => void)[] = [
    () => asked.push(list(two, { state: states[below(2)] }).then((shown) => (next = shown.next))),
    () => asked.push(askList(two, { state: "open", next }).then((res) => isOk(res, 409))),
    () => asked.push(search(two, `words ${below(3)}`)),
    () => asked.push(snapshot(two)),
    () => {
      const user = everyone[below(4)];
      const headers = user && { "x-purr-identity": key(user.userId) };
      asked.push(actsAs(fetch(`${two.pr[DOTCOM]}/acting`, { headers })));
    },
    // The reader switches here; another purr may have, or removes that account meanwhile.
    () => {
      const [first] = stored().toSorted(() => random() - 0.5);
      if (lost.isLost || first === undefined) return;
      const refused = (error: unknown): void => {
        assert.ok(error instanceof AccountChangedError, `${where}: ${String(error)}`);
      };
      asked.push(own.account.activateIdentity(first).then(() => {}, refused));
    },
    // Another purr switches, signs out, removes an account, or signs one in again.
    () => {
      const [first] = stored().toSorted(() => random() - 0.5);
      if (!lost.isLost && first !== undefined) store.set(setActive(store.get(), first));
    },
    () => {
      if (!lost.isLost) store.set({ ...store.get(), mode: "signed-out" });
    },
    () => {
      const { userId } = everyone[below(3)] ?? octocat;
      if (lost.isLost) return;
      const rest = withoutIdentity(store.get(), userId);
      store.set(rest.activeUserId === userId ? { ...rest, mode: "signed-out" } : rest);
    },
    () => {
      const missing = everyone.find(({ userId }) => !stored().includes(userId));
      const one = missing && saved.get(missing.userId);
      if (lost.isLost || !one) return;
      const { data } = upsertIdentity(store.get(), { ...one, credentialAt: `again ${random()}` });
      store.set(below(2) === 0 ? data : setActive(data, one.userId));
    },
    () => {
      const [one] = (store.get().identities ?? []).toSorted(() => random() - 0.5);
      if (lost.isLost || !one) return;
      const again = { ...one, credentialAt: `again ${random()}` };
      store.set(upsertIdentity(store.get(), again).data);
    },
    () => {
      lost.isLost = true;
      setTimeout(() => (lost.isLost = false), 2);
    },
    // GitHub, or the keychain, takes its time.
    () => {
      const { login } = everyone[below(3)] ?? octocat;
      waits.push(own.respondWhenGated(SEARCH, found(login), { as: login }).release);
    },
    () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      prompt = promise;
      waits.push(resolve);
    },
    () => waits.splice(below(waits.length), 1)[0]?.(),
  ];
  for (let step = 0; step < 24; step++) {
    steps[below(steps.length)]?.();
    // oxlint-disable-next-line no-await-in-loop -- one step after the other
    if (below(3) > 0) await new Promise((resolve) => setTimeout(resolve, below(4)));
  }

  for (const release of waits) release();
  const late = new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error(`${where}: a request never settled`)), 5_000).unref();
  });
  await Promise.race([Promise.all(asked), late]);
  lost.isLost = false;
  const last = everyone[below(3)] ?? octocat;
  let data = store.get();
  for (const one of saved.values()) {
    if (!data.identities?.some(({ userId }) => userId === one.userId)) {
      ({ data } = upsertIdentity(data, one));
    }
  }
  store.set(setActive(data, last.userId));
  for (let round = 0; ; round++) {
    // oxlint-disable-next-line no-await-in-loop -- a page asks again and again
    const hosts = await snapshot(two);
    // oxlint-disable-next-line no-await-in-loop -- as above
    const shown = await list(two);
    const loading = shown.sources.some(({ status }) => status !== "ok" && status !== "not-live");
    if (
      !loading &&
      statusOf(shown, key(last.userId))?.status === "ok" &&
      numbersOf(shown.rows).includes(OWN[last.login] ?? 0) &&
      authOf(hosts).login === last.login
    ) {
      return;
    }
    assert.ok(round < 200, `${where}: it never came right: ${JSON.stringify(shown.sources)}`);
    // oxlint-disable-next-line no-await-in-loop -- as above
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

void test("in any order of switches, removals, sign-ins and waits, no answer says one user's as another's", async (t) => {
  for (let seed = 1; seed <= SCHEDULES; seed++) {
    // oxlint-disable-next-line no-await-in-loop -- one server after the other
    await anyOrder(t, seed);
  }
});
