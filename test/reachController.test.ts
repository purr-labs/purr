// The reach refresh controller (spec §7, §11; PR 4c-1 Task 6): it refreshes the persisted reach
// of live identity contexts only — at a context's first settled load, on a daily timer while it
// stays live, and on a cooldown-guarded surprise — and never builds a context except on an
// explicit "Check again" (`refreshNow` with `allowBuild`). With fewer than two identities that
// can act it never opens the reach store and sends nothing. Surprise refreshes never loop.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { answerRoutingByDefault } from "./helpers/multiAccountServer.ts";
import { createInMemorySettingsStore, setActive } from "../src/account/settings.ts";
import { createInMemoryIdentityReach, type ReachSnapshot } from "../src/reach.ts";
import {
  createReachController,
  REACH_REFRESH_DEADLINE_MS,
  SURPRISE_COOLDOWN_MS,
} from "../src/reachController.ts";

const hubot = { login: "hubot", userId: "U_hubot" };
const mona = { login: "mona", userId: "U_mona" };
const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const TTL = 60_001;
const START = Date.parse("2026-11-23T12:00:00.000Z");

const REACH_PATHS = new Set(["/user/orgs", "/user/teams", "/user/repos"]);

/** `login path` of every reach request sent so far, in order. */
const reachRequests = (gh: FakeGitHub): string[] =>
  gh
    .requests()
    .filter((r) => REACH_PATHS.has(r.path) || r.path.startsWith("/organizations/"))
    .map((r) => `${r.login} ${r.path}`);

const fullRefresh = (login: string): string[] => [
  `${login} /user/orgs`,
  `${login} /user/teams`,
  `${login} /user/repos`,
];

/** One turn of the event loop (setImmediate, which the mocked timers leave real). */
const turn = (): Promise<undefined> =>
  new Promise((resolve) => setImmediate(() => resolve(undefined)));

/** Lets background refreshes run to completion. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await turn();
};

const snapshot = (
  over: Partial<ReachSnapshot> & { refreshedAt: string },
): Omit<ReachSnapshot, "refreshedAt"> & { refreshedAt: string } => ({
  credentialAt: null,
  complete: { orgs: true, repos: true, teams: true },
  orgs: [],
  repos: [],
  privateRepos: [],
  teams: [],
  needsAuthorising: [],
  ...over,
});

const iso = (ms: number): string => new Date(ms).toISOString();

/** octocat (active) plus `others`, each stored with the `credentialAt` given for its user id. */
const settingsWith = (
  others: readonly { login: string; userId: string }[],
  credentialAt: Readonly<Record<string, string>> = {},
) =>
  createInMemorySettingsStore({
    mode: { source: "gh" },
    activeUserId: "U_octocat",
    identities: [{ login: "octocat", userId: "U_octocat" }, ...others].map((i) => ({
      userId: i.userId,
      login: i.login,
      ghAccount: i.login,
      source: "gh" as const,
      confirmed: true,
      addedAt: new Date(0).toISOString(),
      ...(credentialAt[i.userId] !== undefined ? { credentialAt: credentialAt[i.userId] } : {}),
    })),
  });

const setup = async (
  t: TestContext,
  options: {
    others?: { login: string; userId: string }[];
    live?: string[];
    credentialAt?: Record<string, string>;
    /** Seeds the store before the controller starts. */
    seed?: (reach: ReturnType<typeof createInMemoryIdentityReach>) => void;
    timers?: boolean;
    start?: boolean;
  } = {},
) => {
  const others = options.others ?? [hubot];
  const saved = settingsWith(others, options.credentialAt);
  const settings = { flicker: false };
  const gh = fakeGitHub(t, {
    others,
    settings: {
      ...saved,
      get: () => (settings.flicker ? { mode: "auto" } : saved.get()),
    },
  });
  await gh.account.ready;
  answerRoutingByDefault(gh);
  for (const userId of options.live ?? []) {
    await gh.identities.contextFor({ userId }).account.ready;
  }
  if (options.timers) t.mock.timers.enable({ apis: ["setTimeout"] });
  const reach = createInMemoryIdentityReach();
  options.seed?.(reach);
  let clock = START;
  let opened = 0;
  const updated: string[] = [];
  /** Each `onUpdated` with the SAML owners it names, sorted. */
  const told: [string, string[]][] = [];
  /** The `teamsChanged` flag of each `onUpdated`. */
  const teamsTold: (boolean | undefined)[] = [];
  const make = () =>
    createReachController({
      contexts: gh.identities,
      store: () => {
        opened += 1;
        return reach;
      },
      now: () => clock,
      onUpdated: (userId, ssoOwners, teamsChanged) => {
        teamsTold.push(teamsChanged);
        updated.push(userId);
        told.push([userId, [...ssoOwners].toSorted()]);
      },
    });
  let controller: ReturnType<typeof createReachController> | null = null;
  const start = (): ReturnType<typeof createReachController> => {
    controller ??= make();
    return controller;
  };
  t.after(() => controller?.dispose());
  if (options.start !== false) {
    start();
    await settle();
  }
  return {
    gh,
    reach,
    /**
     * While `flicker` is set, the settings can't be read when a context is looked up, and can
     * again when its account is asked whether to retire it: contexts are kept, and not live.
     */
    settings,
    /** Starts the controller (with `start: false`, the test starts it once its rules are set). */
    start,
    get controller() {
      return start();
    },
    opened: () => opened,
    updated,
    told,
    teamsTold,
    now: () => clock,
    /** Moves the controller's clock (and the mocked timers, when enabled). */
    advance: (ms: number) => {
      clock += ms;
      if (options.timers) t.mock.timers.tick(ms);
    },
  };
};

/** Signs `user`'s live pinned context out, so it cannot act. */
const signOut = async (gh: FakeGitHub, user: { login: string; userId: string }) => {
  const ctx = gh.identities.contextFor({ userId: user.userId });
  await ctx.account.ready;
  gh.account.ghLogout(user.login);
  gh.account.advance(TTL);
  await assert.rejects(ctx.account.lease());
  assert.equal(ctx.account.state().kind, "signed-out");
};

void test("with fewer than two acting candidates the controller never opens the store or sends a request on its own", async (t) => {
  // One stored identity.
  const alone = await setup(t, { others: [] });
  alone.controller.surprise(alone.gh.identities.default, { owner: "acme", saml: true });
  alone.controller.surprise(alone.gh.identities.default, {
    owner: "globex",
    repo: "globex/app",
    accessError: true,
  });
  assert.equal(await alone.controller.refreshNow("U_octocat", { allowBuild: true }), false);
  await settle();
  assert.equal(alone.opened(), 0, "the reach store is never opened");
  assert.deepEqual(reachRequests(alone.gh), []);
  assert.deepEqual(alone.updated, []);

  // A second stored identity that cannot act (its live context is signed out).
  const gh = fakeGitHub(t, { others: [hubot] });
  await gh.account.ready;
  answerRoutingByDefault(gh);
  await signOut(gh, hubot);
  let opened = 0;
  const reach = createInMemoryIdentityReach();
  const controller = createReachController({
    contexts: gh.identities,
    store: () => {
      opened += 1;
      return reach;
    },
  });
  t.after(() => controller.dispose());
  await settle();
  controller.surprise(gh.identities.default, { owner: "acme", saml: true });
  assert.equal(await controller.refreshNow(hubot.userId, { allowBuild: true }), false);
  await settle();
  assert.equal(opened, 0, "the reach store is never opened");
  assert.deepEqual(reachRequests(gh), []);
  // An explicit Check again of the one that can act still checks it: with two stored, the
  // warning it maintains is shown.
  assert.equal(await controller.refreshNow("U_octocat"), true);
  assert.equal(opened > 0, true);
  assert.deepEqual(reachRequests(gh), fullRefresh("octocat"));
});

void test("a second usable identity refreshes live contexts only and builds no context for non-live identities", async (t) => {
  const s = await setup(t, { others: [hubot, mona] });

  // Only the default context is live: only octocat's reach is read.
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"));
  assert.equal(s.gh.identities.live().length, 1, "no context was built");
  assert.equal(s.gh.identities.liveFor(hubot), null);
  assert.equal(s.gh.identities.liveFor(mona), null);
  assert.equal(s.reach.get(hubot.userId), null);
  assert.equal(s.reach.get(mona.userId), null);
  const octocat = s.reach.get("U_octocat");
  assert.equal(octocat?.refreshedAt, iso(START));
  assert.equal(octocat?.credentialAt, null);
  assert.deepEqual(s.updated, ["U_octocat"]);

  // A context built later (a tab bound to hubot) refreshes once it has loaded.
  await s.gh.identities.contextFor(hubot).account.ready;
  await settle();
  assert.deepEqual(reachRequests(s.gh), [...fullRefresh("octocat"), ...fullRefresh("hubot")]);
  assert.equal(s.reach.get(hubot.userId)?.refreshedAt, iso(START));
  assert.equal(s.reach.get(mona.userId), null, "mona stays unread");
});

void test("a fresh persisted snapshot with matching credentialAt (including null on legacy gh) skips initial fetch and arms the daily timer", async (t) => {
  const s = await setup(t, {
    others: [hubot],
    live: [hubot.userId],
    credentialAt: { [hubot.userId]: "2026-11-01T00:00:00.000Z-a1" },
    timers: true,
    seed: (reach) => {
      // octocat has no credentialAt (legacy gh entry): a null snapshot credentialAt matches.
      reach.setRefreshed("U_octocat", snapshot({ refreshedAt: iso(START - 2 * HOUR) }), START);
      reach.setRefreshed(
        hubot.userId,
        snapshot({
          refreshedAt: iso(START - 6 * HOUR),
          credentialAt: "2026-11-01T00:00:00.000Z-a1",
        }),
        START,
      );
    },
  });
  assert.deepEqual(reachRequests(s.gh), [], "both snapshots are fresh");

  // hubot's snapshot turns 24 h old first (18 h from now), octocat's 4 h later.
  s.advance(18 * HOUR - 1);
  await settle();
  assert.deepEqual(reachRequests(s.gh), []);
  s.advance(1);
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("hubot"));
  assert.equal(s.reach.get(hubot.userId)?.refreshedAt, iso(START + 18 * HOUR));

  s.advance(4 * HOUR);
  await settle();
  assert.deepEqual(reachRequests(s.gh), [...fullRefresh("hubot"), ...fullRefresh("octocat")]);

  // Each refresh re-arms the daily timer.
  s.advance(DAY - 4 * HOUR);
  await settle();
  assert.deepEqual(reachRequests(s.gh), [
    ...fullRefresh("hubot"),
    ...fullRefresh("octocat"),
    ...fullRefresh("hubot"),
  ]);
});

void test("a changed credentialAt refreshes immediately", async (t) => {
  const s = await setup(t, {
    others: [hubot],
    live: [hubot.userId],
    credentialAt: { U_octocat: "2026-11-20T00:00:00.000Z-new", [hubot.userId]: "h-1" },
    seed: (reach) => {
      // Fresh, but recorded under octocat's previous credential.
      reach.setRefreshed(
        "U_octocat",
        snapshot({ refreshedAt: iso(START - HOUR), credentialAt: "2026-11-01T00:00:00.000Z-old" }),
        START,
      );
      // Recorded before credentialAt existed on hubot's entry.
      reach.setRefreshed(hubot.userId, snapshot({ refreshedAt: iso(START - HOUR) }), START);
    },
  });
  assert.deepEqual(
    reachRequests(s.gh).toSorted(),
    [...fullRefresh("hubot"), ...fullRefresh("octocat")].toSorted(),
  );
  assert.equal(s.reach.get("U_octocat")?.credentialAt, "2026-11-20T00:00:00.000Z-new");
  assert.equal(s.reach.get(hubot.userId)?.credentialAt, "h-1");
});

void test("a stale-generation response is discarded without writing to the store", async (t) => {
  const s = await setup(t, { others: [hubot], start: false });
  const gate = s.gh.respondWhenGated("/user/repos", { status: 200, body: [] }, { as: "octocat" });
  s.start(); // octocat's first refresh reaches /user/repos and waits there
  await gate.reached();

  // The default account now serves hubot: octocat's in-flight answer is from an old generation.
  await s.gh.account.switchUser("token_hubot", { id: hubot.userId, login: hubot.login });
  gate.release();
  await settle();

  assert.equal(s.reach.get("U_octocat"), null, "octocat's stale answer is never written");
  assert.ok(!s.updated.includes("U_octocat"));
  // The default context's new user is refreshed on its own.
  assert.equal(s.reach.get(hubot.userId)?.refreshedAt, iso(START));
});

void test("an unseen external org refreshes once, preserves checkedOwners across setRefreshed, and never loops on later PRs", async (t) => {
  const s = await setup(t, {
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshot({ refreshedAt: iso(START - HOUR), orgs: ["acme"] }),
        START,
      );
    },
  });
  assert.deepEqual(reachRequests(s.gh), []);
  const ctx = s.gh.identities.default;

  // A known org and the identity's own login are not surprises.
  s.controller.surprise(ctx, { owner: "Acme", repo: "acme/app" });
  s.controller.surprise(ctx, { owner: "OctoCat", repo: "octocat/dotfiles" });
  await settle();
  assert.deepEqual(reachRequests(s.gh), []);

  s.controller.surprise(ctx, { owner: "Globex", repo: "globex/app" });
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"));
  assert.ok(s.reach.hasSeenOwner("U_octocat", "globex", s.now()), "globex is checked");

  // Later PRs under globex, past the cooldown: no further refresh.
  s.advance(SURPRISE_COOLDOWN_MS + 1);
  s.controller.surprise(ctx, { owner: "globex", repo: "globex/other" });
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"));

  // An explicit refresh (setRefreshed) keeps the check: still no surprise refresh after it.
  assert.equal(await s.controller.refreshNow("U_octocat"), true);
  s.advance(SURPRISE_COOLDOWN_MS + 1);
  s.controller.surprise(ctx, { owner: "globex", repo: "globex/third" });
  await settle();
  assert.deepEqual(reachRequests(s.gh), [...fullRefresh("octocat"), ...fullRefresh("octocat")]);
  assert.ok(s.reach.hasSeenOwner("U_octocat", "globex", s.now()));
});

void test("an unseen org hit during the 15-minute cooldown is not recorded in checkedOwners until a refresh actually runs", async (t) => {
  assert.equal(SURPRISE_COOLDOWN_MS, 15 * 60 * 1_000);
  const s = await setup(t, {
    seed: (reach) => {
      reach.setRefreshed("U_octocat", snapshot({ refreshedAt: iso(START - HOUR) }), START);
    },
  });
  const ctx = s.gh.identities.default;
  s.controller.surprise(ctx, { owner: "globex", repo: "globex/app" });
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"));

  // Inside the cooldown: no refresh, and initech is not marked checked.
  s.advance(SURPRISE_COOLDOWN_MS - 1);
  s.controller.surprise(ctx, { owner: "initech", repo: "initech/app" });
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"));
  assert.equal(s.reach.hasSeenOwner("U_octocat", "initech", s.now()), false);

  // Once the cooldown has passed, the next initech PR refreshes and records it.
  s.advance(1);
  s.controller.surprise(ctx, { owner: "initech", repo: "initech/app" });
  await settle();
  assert.deepEqual(reachRequests(s.gh), [...fullRefresh("octocat"), ...fullRefresh("octocat")]);
  assert.ok(s.reach.hasSeenOwner("U_octocat", "initech", s.now()));
});

void test("repeated SAML failures for an already-recorded org trigger no further refresh", async (t) => {
  const s = await setup(t, {
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshot({ refreshedAt: iso(START - HOUR), orgs: ["acme"] }),
        START,
      );
    },
  });
  const ctx = s.gh.identities.default;

  s.controller.surprise(ctx, { owner: "Acme", repo: "acme/app", saml: true });
  await settle();
  // Recorded at once (onUpdated), then one refresh; REST withheld nothing, yet the SAML answer
  // keeps acme recorded so the next failure is not new.
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"));
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, [{ login: "acme" }]);
  assert.deepEqual(s.updated, ["U_octocat", "U_octocat"]);

  for (let i = 0; i < 3; i++) {
    s.advance(SURPRISE_COOLDOWN_MS + 1);
    s.controller.surprise(ctx, { owner: "acme", repo: `acme/repo-${i}`, saml: true });
  }
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"), "no further refresh");
  assert.deepEqual(s.updated, ["U_octocat", "U_octocat"], "nothing new to publish");
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, [{ login: "acme" }]);
});

void test("lostAccess records notVisibleRepos when the refresh runs and skips further refreshes while that entry is fresh", async (t) => {
  const s = await setup(t, {
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshot({
          refreshedAt: iso(START - HOUR),
          orgs: ["acme"],
          repos: ["acme/app", "acme/tools"],
        }),
        START,
      );
    },
  });
  const ctx = s.gh.identities.default;
  // octocat stays a member of acme: only lost access can start a refresh here.
  s.gh.respondAlways("/user/orgs", JSON.stringify([{ login: "acme" }]), { as: "octocat" });

  // An access error on a repo the snapshot never listed is not lost access.
  s.controller.surprise(ctx, { owner: "acme", repo: "acme/unlisted", accessError: true });
  await settle();
  assert.deepEqual(reachRequests(s.gh), []);
  assert.equal(s.reach.hasFreshNotVisibleRepo("U_octocat", "acme/unlisted", s.now()), false);

  // Lost access to acme/app: recorded as the refresh runs (REST no longer lists it).
  s.gh.respondWhen("/user/repos", JSON.stringify([{ full_name: "acme/tools" }]), {
    as: "octocat",
  });
  s.controller.surprise(ctx, { owner: "acme", repo: "Acme/App", accessError: true });
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"));
  assert.ok(s.reach.hasFreshNotVisibleRepo("U_octocat", "acme/app", s.now()));

  // While the entry is fresh, later failures on the repo refresh nothing.
  s.advance(SURPRISE_COOLDOWN_MS + 1);
  s.controller.surprise(ctx, { owner: "acme", repo: "acme/app", accessError: true });
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"));

  // REST still lists a repo whose read failed: the entry outlives the refresh it triggered.
  s.gh.respondWhen(
    "/user/repos",
    JSON.stringify([{ full_name: "acme/tools" }, { full_name: "acme/app" }]),
    { as: "octocat" },
  );
  s.advance(SURPRISE_COOLDOWN_MS + 1);
  s.controller.surprise(ctx, { owner: "acme", repo: "acme/tools", accessError: true });
  await settle();
  assert.deepEqual(reachRequests(s.gh), [...fullRefresh("octocat"), ...fullRefresh("octocat")]);
  assert.ok(s.reach.hasFreshNotVisibleRepo("U_octocat", "acme/tools", s.now()));
  s.advance(SURPRISE_COOLDOWN_MS + 1);
  s.controller.surprise(ctx, { owner: "acme", repo: "acme/tools", accessError: true });
  await settle();
  assert.deepEqual(reachRequests(s.gh), [...fullRefresh("octocat"), ...fullRefresh("octocat")]);
});

void test("two lost repos that REST still lists, failing in turn past the cooldown, refresh exactly twice", async (t) => {
  const s = await setup(t, {
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshot({ refreshedAt: iso(START - HOUR), orgs: ["acme"], repos: ["acme/a", "acme/b"] }),
        START,
      );
    },
  });
  const ctx = s.gh.identities.default;
  s.gh.respondAlways("/user/orgs", JSON.stringify([{ login: "acme" }]), { as: "octocat" });
  s.gh.respondAlways(
    "/user/repos",
    JSON.stringify([{ full_name: "acme/a" }, { full_name: "acme/b" }]),
    { as: "octocat" },
  );

  for (let round = 0; round < 6; round++) {
    s.controller.surprise(ctx, {
      owner: "acme",
      repo: round % 2 === 0 ? "acme/a" : "acme/b",
      accessError: true,
    });
    await settle();
    s.advance(SURPRISE_COOLDOWN_MS + 1);
  }
  assert.deepEqual(reachRequests(s.gh), [...fullRefresh("octocat"), ...fullRefresh("octocat")]);
  assert.ok(s.reach.hasFreshNotVisibleRepo("U_octocat", "acme/a", s.now()));
  assert.ok(s.reach.hasFreshNotVisibleRepo("U_octocat", "acme/b", s.now()));
});

void test("two SAML orgs REST never names, refusing in turn past the cooldown, refresh exactly twice", async (t) => {
  const s = await setup(t, {
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshot({ refreshedAt: iso(START - HOUR), orgs: ["acme", "globex"] }),
        START,
      );
    },
  });
  const ctx = s.gh.identities.default;

  for (let round = 0; round < 6; round++) {
    const owner = round % 2 === 0 ? "acme" : "globex";
    s.controller.surprise(ctx, { owner, repo: `${owner}/app`, saml: true });
    await settle();
    s.advance(SURPRISE_COOLDOWN_MS + 1);
  }
  assert.deepEqual(reachRequests(s.gh), [...fullRefresh("octocat"), ...fullRefresh("octocat")]);
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, [
    { login: "acme" },
    { login: "globex" },
  ]);
});

void test("Check again during a surprise refresh replaces it, keeps its owner check, and drops noted SAML orgs", async (t) => {
  const s = await setup(t, {
    seed: (reach) => {
      reach.setRefreshed("U_octocat", snapshot({ refreshedAt: iso(START - HOUR) }), START);
      reach.noteNeedsAuthorising("U_octocat", { login: "acme" });
    },
  });
  const gate = s.gh.respondWhenGated("/user/repos", { status: 200, body: [] }, { as: "octocat" });
  s.controller.surprise(s.gh.identities.default, { owner: "globex", repo: "globex/app" });
  await gate.reached();

  // The user authorised acme in the browser, then clicked Check again: a fresh read runs.
  const checked = s.controller.refreshNow("U_octocat");
  await settle();
  gate.release();
  assert.equal(await checked, true);
  await settle();
  assert.deepEqual(reachRequests(s.gh), [...fullRefresh("octocat"), ...fullRefresh("octocat")]);
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, [], "Check again drops noted orgs");
  assert.ok(s.reach.hasSeenOwner("U_octocat", "globex", s.now()), "the surprise's check is kept");
});

void test("a refresh replaced by another context of the same user still arms its own context's timer", async (t) => {
  const s = await setup(t, {
    others: [hubot],
    timers: true,
    start: false,
    seed: (reach) => {
      reach.setRefreshed("U_octocat", snapshot({ refreshedAt: iso(START) }), START);
    },
  });
  await s.gh.identities.contextFor(hubot).account.ready;
  const gate = s.gh.respondWhenGated("/user/repos", { status: 200, body: [] }, { as: "hubot" });
  s.start(); // hubot's pinned context has no snapshot: its refresh waits at /user/repos
  await gate.reached();

  // The default now serves hubot too: its refresh replaces the pinned context's one.
  await s.gh.account.switchUser("token_hubot", { id: hubot.userId, login: hubot.login });
  await settle();
  gate.release();
  await settle();
  assert.equal(s.reach.get(hubot.userId)?.refreshedAt, iso(START));
  const afterSwitch = reachRequests(s.gh).length;

  // Back to octocat: hubot is served by its pinned context alone, which keeps a daily timer.
  await s.gh.account.switchUser("token_octocat", { id: "U_octocat", login: "octocat" });
  await settle();
  s.advance(DAY);
  await settle();
  assert.ok(
    reachRequests(s.gh).slice(afterSwitch).includes("hubot /user/orgs"),
    "hubot is refreshed a day later through its pinned context",
  );
});

void test("refreshNow with allowBuild builds a non-live stored identity on explicit user click and bypasses cooldown", async (t) => {
  const s = await setup(t, { others: [hubot] });
  const before = reachRequests(s.gh);
  assert.deepEqual(before, fullRefresh("octocat"));

  // Without allowBuild a non-live identity is not built.
  assert.equal(await s.controller.refreshNow(hubot.userId), false);
  assert.equal(s.gh.identities.liveFor(hubot), null);
  assert.equal(await s.controller.refreshNow("U_nobody", { allowBuild: true }), false);
  assert.deepEqual(reachRequests(s.gh), before);

  // The click builds hubot's context and refreshes it.
  assert.equal(await s.controller.refreshNow(hubot.userId, { allowBuild: true }), true);
  const ctx = s.gh.identities.liveFor(hubot);
  assert.ok(ctx, "hubot's context was built");
  await settle();
  assert.deepEqual(reachRequests(s.gh), [...before, ...fullRefresh("hubot")]);
  assert.equal(s.reach.get(hubot.userId)?.refreshedAt, iso(START));

  // A surprise just refreshed hubot; Check again right after still runs.
  s.controller.surprise(ctx, { owner: "globex", repo: "globex/app" });
  await settle();
  assert.deepEqual(reachRequests(s.gh), [
    ...before,
    ...fullRefresh("hubot"),
    ...fullRefresh("hubot"),
  ]);
  assert.equal(await s.controller.refreshNow(hubot.userId, { allowBuild: true }), true);
  assert.deepEqual(reachRequests(s.gh), [
    ...before,
    ...fullRefresh("hubot"),
    ...fullRefresh("hubot"),
    ...fullRefresh("hubot"),
  ]);
});

void test("a context kept while the settings can't be read keeps its daily refresh", async (t) => {
  for (const moment of ["timer", "refresh"] as const) {
    const s = await setup(t, {
      others: [hubot],
      live: [hubot.userId],
      timers: true,
      start: false,
      seed: (reach) => {
        reach.setRefreshed("U_octocat", snapshot({ refreshedAt: iso(START) }), START);
        if (moment === "timer") {
          reach.setRefreshed(hubot.userId, snapshot({ refreshedAt: iso(START - HOUR) }), START);
        }
      },
    });
    const ctx = s.gh.identities.contextFor(hubot);
    if (moment === "timer") {
      s.start();
      await settle();
      // hubot's snapshot turns a day old.
      s.settings.flicker = true;
      s.advance(23 * HOUR);
    } else {
      const gate = s.gh.respondWhenGated("/user/repos", { status: 200, body: [] }, { as: "hubot" });
      s.start();
      await gate.reached();
      s.settings.flicker = true;
      gate.release();
    }
    await settle();
    s.settings.flicker = false;
    assert.equal(s.gh.identities.contextFor(hubot), ctx, `${moment}: the context is kept`);
    const before = s.gh.requestsAs("hubot").length;

    s.advance(DAY);
    await settle();
    assert.equal(s.gh.requestsAs("hubot").length, before + 3, `${moment}: refreshed a day later`);
    assert.equal(s.reach.get(hubot.userId)?.refreshedAt, iso(s.now()), moment);
    s.controller.dispose();
    t.mock.timers.reset();
  }
});

void test("a context found retired when its daily refresh comes due is not looked at again", async (t) => {
  const s = await setup(t, {
    others: [hubot, mona],
    live: [hubot.userId],
    timers: true,
    seed: (reach) => {
      reach.setRefreshed("U_octocat", snapshot({ refreshedAt: iso(START) }), START);
      reach.setRefreshed(hubot.userId, snapshot({ refreshedAt: iso(START - HOUR) }), START);
    },
  });
  const ids = s.gh.identities;
  const ctx = ids.contextFor(hubot);
  let looks = 0;
  const isLive = ids.isLive.bind(ids);
  ids.isLive = (c) => {
    if (c === ctx) looks++;
    return isLive(c);
  };
  // Removed by another process: nothing here noticed yet.
  const { settings } = s.gh.account;
  settings.set({
    ...settings.get(),
    identities: settings.get().identities?.filter((i) => i.userId !== hubot.userId),
  });
  s.advance(23 * HOUR);
  await settle();
  assert.equal(looks, 1, "its timer came due");
  s.advance(2 * DAY);
  await settle();
  assert.equal(looks, 1, "a retired context has no timer");
  assert.equal(s.gh.requestsAs("hubot").length, 0);

  // Retired while its refresh runs: the refresh's end arms no timer either.
  const monaCtx = ids.contextFor(mona);
  const gate = s.gh.respondWhenGated("/user/teams", { status: 200, body: [] }, { as: "mona" });
  await gate.reached();
  await s.gh.account.removeIdentity(mona.userId);
  ids.live(); // the sweep retires mona's context
  gate.release();
  await settle();
  let monaLooks = 0;
  ids.isLive = (c) => {
    if (c === monaCtx) monaLooks++;
    return isLive(c);
  };
  s.advance(2 * DAY);
  await settle();
  assert.equal(monaLooks, 0, "a context retired mid-refresh has no timer");
});

void test("retiring a context cancels its timer and its in-flight refresh", async (t) => {
  const s = await setup(t, {
    others: [hubot, mona],
    live: [hubot.userId],
    timers: true,
    seed: (reach) => {
      reach.setRefreshed("U_octocat", snapshot({ refreshedAt: iso(START - HOUR) }), START);
      reach.setRefreshed(hubot.userId, snapshot({ refreshedAt: iso(START - HOUR) }), START);
    },
  });
  assert.deepEqual(reachRequests(s.gh), []);

  await s.gh.account.removeIdentity(hubot.userId);
  s.gh.identities.live(); // the sweep retires hubot's context
  s.advance(DAY);
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"), "only octocat's timer fired");

  // A context retired mid-refresh sends nothing more, even once its user is stored again
  // (signed in anew: the retired context's account could still lease).
  const monaCtx = s.gh.identities.contextFor(mona);
  const gate = s.gh.respondWhenGated("/user/teams", { status: 200, body: [] }, { as: "mona" });
  await monaCtx.account.ready;
  await gate.reached();
  const saved = s.gh.account.settings.get();
  await s.gh.account.removeIdentity(mona.userId);
  s.gh.identities.live(); // the sweep retires mona's context
  s.gh.account.settings.set(saved);
  gate.release();
  await settle();
  assert.deepEqual(reachRequests(s.gh), [
    ...fullRefresh("octocat"),
    "mona /user/orgs",
    "mona /user/teams",
  ]);
  assert.equal(s.reach.get(mona.userId), null);
});

void test("a refresh past its deadline is abandoned without writing", async (t) => {
  const s = await setup(t, { others: [hubot], timers: true, start: false });
  const gate = s.gh.respondWhenGated("/user/teams", { status: 200, body: [] }, { as: "octocat" });
  s.start();
  await gate.reached();
  s.advance(REACH_REFRESH_DEADLINE_MS);
  await settle();
  gate.release();
  await settle();
  assert.deepEqual(reachRequests(s.gh), ["octocat /user/orgs", "octocat /user/teams"]);
  assert.equal(s.reach.get("U_octocat"), null);
});

void test("onUpdated names the SAML owners that entered or left needsAuthorising, so a new SAML org is told once", async (t) => {
  const s = await setup(t, {
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshot({ refreshedAt: iso(START - HOUR), orgs: ["acme"] }),
        START,
      );
    },
  });
  assert.deepEqual(s.told, [], "a fresh snapshot: no refresh");
  const ctx = s.gh.identities.default;

  // Noted at once (acme), then the refresh that follows keeps it: nothing more to tell.
  s.controller.surprise(ctx, { owner: "Acme", repo: "acme/app", saml: true });
  await settle();
  assert.deepEqual(s.told, [
    ["U_octocat", ["acme"]],
    ["U_octocat", []],
  ]);

  // "Check again" drops the noted org: acme left.
  assert.equal(await s.controller.refreshNow("U_octocat"), true);
  assert.deepEqual(s.told.at(-1), ["U_octocat", ["acme"]]);
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, []);
});

void test("onUpdated says when a refresh changed the effective team memberships, and only then", async (t) => {
  const s = await setup(t, {
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshot({ refreshedAt: iso(START - HOUR), teams: ["acme/backend"] }),
        START,
      );
    },
  });
  assert.equal(await s.controller.refreshNow("U_octocat"), true);
  assert.deepEqual(s.teamsTold, [true], "the read found no teams: acme/backend left");
  assert.equal(await s.controller.refreshNow("U_octocat"), true);
  assert.deepEqual(s.teamsTold, [true, false], "the same teams again: nothing changed");
});

void test("the scheduled daily refresh drops SAML orgs noted from refusals, so one REST never names heals within a day", async (t) => {
  const s = await setup(t, {
    timers: true,
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshot({ refreshedAt: iso(START - 23 * HOUR), orgs: ["acme"] }),
        START,
      );
      reach.noteNeedsAuthorising("U_octocat", { login: "acme" });
    },
  });
  assert.deepEqual(reachRequests(s.gh), [], "fresh for another hour");

  s.advance(HOUR);
  await settle();
  assert.deepEqual(reachRequests(s.gh), fullRefresh("octocat"));
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, [], "REST withheld nothing");
  assert.deepEqual(s.told, [["U_octocat", ["acme"]]]);
});

void test("a scheduled refresh that comes due while a surprise refresh runs replaces it, keeping the owner check", async (t) => {
  const s = await setup(t, {
    timers: true,
    seed: (reach) => {
      reach.setRefreshed(
        "U_octocat",
        snapshot({ refreshedAt: iso(START - 23 * HOUR), orgs: ["acme"] }),
        START,
      );
      reach.noteNeedsAuthorising("U_octocat", { login: "acme" });
    },
  });
  const gate = s.gh.respondWhenGated("/user/repos", { status: 200, body: [] }, { as: "octocat" });
  s.advance(HOUR - 60_000);
  // An unseen owner: a surprise refresh starts and waits on /user/repos.
  s.controller.surprise(s.gh.identities.default, { owner: "initech", repo: "initech/app" });
  await gate.reached();
  // The daily refresh comes due meanwhile: it must still drop the noted SAML org.
  s.advance(60_000);
  await settle();
  gate.release();
  await settle();
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, []);
  assert.ok(s.reach.hasSeenOwner("U_octocat", "initech", s.now()), "the owner check landed");
});

void test("a refresh under a rotated credential that withholds the same SAML org again tells the tabs", async (t) => {
  const s = await setup(t, {
    start: false,
    credentialAt: { U_octocat: "2026-11-20T00:00:00.000Z-new" },
    seed: (reach) => {
      // Recorded under the credential since replaced: a tab shows none of it.
      reach.setRefreshed(
        "U_octocat",
        snapshot({
          refreshedAt: iso(START - HOUR),
          credentialAt: "2026-11-01T00:00:00.000Z-old",
          needsAuthorising: [{ id: "101", login: "acme" }],
        }),
        START,
      );
    },
  });
  s.gh.respondAlways(
    "/user/orgs",
    { status: 200, headers: { "x-github-sso": "partial-results; organizations=101" }, body: [] },
    { as: "octocat" },
  );
  s.start(); // the changed credentialAt refreshes at once
  await settle();
  assert.deepEqual(s.reach.get("U_octocat")?.needsAuthorising, [{ id: "101", login: "acme" }]);
  assert.deepEqual(s.told, [["U_octocat", ["acme"]]]);
});

void test("what the default account ran into is noted of the user it served, not of one another purr made active", async (t) => {
  const { controller, gh, reach } = await setup(t);
  const { settings } = gh.account;
  settings.set(setActive(settings.get(), hubot.userId));
  gh.account.identities();
  controller.surprise(gh.identities.default, { owner: "acme", saml: true });
  const refusing = (userId: string) =>
    reach.get(userId)?.needsAuthorising.map(({ login }) => login) ?? [];
  assert.deepEqual([refusing("U_octocat"), refusing(hubot.userId)], [["acme"], []]);
  await settle();
});
