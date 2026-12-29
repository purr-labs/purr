// The finder's search and recents, and the tabs' titles and activity, over two servers: what is
// kept of a server that is late or failing, and what is gone with an account.

import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  BrowsePrRow,
  HostEntry,
  ListsActivityPayload,
  ListsBrowsePayload,
  ListsIdentityBody,
  ListsIdentityPayload,
  ListsRecentPayload,
  ListsSearchBody,
  ListsSearchPayload,
  PrIdentity,
  PrRefPayload,
} from "@purr/api-types";

import { SessionTelemetry } from "../components/SessionTelemetry.tsx";
import { adoptHosts, heldHosts } from "../lib/hostRevisions.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { makeSession, resetUi, testRef } from "../test/fixtures.tsx";
import {
  authOn,
  hostsAnswer,
  isHostsUrl,
  loadingHost,
  OTHER_HOST as GHE,
  readyHost,
  seedHosts,
  signedOutOn,
  TEST_HOST as DOTCOM,
  withRevision,
} from "../test/hosts.ts";
import { stampsNow } from "../test/lists.ts";
import { readActivityOf, useActivity } from "./activity.ts";
import { useBrowsePrs } from "./browsePrs.ts";
import { useConfirmedPulls, useTabIdentities } from "./identity.ts";
import { rereadHost } from "./hosts.ts";
import { activityKey, prSearchKey, sessionKey, type BrowseParams } from "./keys.ts";
import { usePrSearch } from "./prSearch.ts";
import { useRecentPrs } from "./recentPrs.ts";
import { useUsage } from "./usage.ts";

const LOGINS: Record<string, string> = { [DOTCOM]: "octocat", [GHE]: "mona" };
const HOSTS = [DOTCOM, GHE];
const accountOn = (host: string): string => `github:${host}:${LOGINS[host]!}`;
const smokeOn = (host: string, number = 1): PrRefPayload => ({
  ...testRef(number, { repoPath: "octo/smoke", locator: `${host}/smoke/${number}` }),
  host,
});
const readAs = (host: string): { host: string; as: string[] } => ({ host, as: [accountOn(host)] });
/** The accounts of `hosts` as they are now, which an answer of theirs is stamped with. */
const stampsOf = (hosts: readonly string[]) =>
  stampsNow().filter(({ host }) => hosts.includes(host));

type ListsAnswers = {
  "/api/lists/browse": () => ListsBrowsePayload | Promise<ListsBrowsePayload>;
  "/api/lists/search": (body: ListsSearchBody) => ListsSearchPayload | Promise<ListsSearchPayload>;
  "/api/lists/recent": () => ListsRecentPayload | Promise<ListsRecentPayload>;
  "/api/lists/identity": (
    body: ListsIdentityBody,
  ) => ListsIdentityPayload | Promise<ListsIdentityPayload>;
  "/api/lists/activity": () => ListsActivityPayload | Promise<ListsActivityPayload>;
};
let answers: Partial<ListsAnswers>;
/** What `GET /api/hosts/<host>` answers; what the page holds already, unless a test says. */
let hostsSaid: (() => HostEntry[]) | null;
/** How long that takes. */
let hostsWait: number;
let sent: { path: string; body: unknown }[];
const sentTo = (path: string): unknown[] =>
  sent.filter((request) => request.path.split("?")[0] === path).map(({ body }) => body);

const seed = (...hosts: HostEntry[]): void => seedHosts(...hosts);
const signedIn = (host: string, revision = `${host}.1`): HostEntry =>
  readyHost(authOn(host, LOGINS[host]!, { revision }));

/** Which servers a list is of: `absent` ones gave nothing, and are asked again in `retryAfterMs`. */
const partsBut = (absent: readonly string[], retryAfterMs = 60_000) =>
  HOSTS.map((host) =>
    absent.includes(host)
      ? { host, status: "loading" as const, retryAfterMs }
      : { host, status: "ok" as const },
  );
const present = (absent: readonly string[]): string[] =>
  HOSTS.filter((host) => !absent.includes(host));

const recentsBut = (absent: readonly string[], retryAfterMs?: number): ListsRecentPayload => ({
  prs: present(absent).map((host) => ({ ...smokeOn(host), ...readAs(host), source: "session" })),
  hosts: partsBut(absent, retryAfterMs),
  stamps: stampsOf(present(absent)),
});
const foundBut = (absent: readonly string[], title = "Smoke"): ListsSearchPayload => ({
  prs: present(absent).map((host) => ({
    ...smokeOn(host),
    ...readAs(host),
    title,
    source: "search",
    searchRank: 0,
  })),
  remotes: HOSTS.map((host) => ({
    host,
    remote: absent.includes(host) ? { status: "loading", retryAfterMs: 60_000 } : { status: "ok" },
  })),
  stamps: stampsOf(present(absent)),
});
const activityBut = (absent: readonly string[]): ListsActivityPayload => ({
  activity: present(absent).map((host) => ({
    locator: smokeOn(host).locator,
    ...readAs(host),
    activity: {
      updatedAt: "2026-09-01T00:00:00Z",
      headOid: host,
      checksOverall: "success",
      events: [],
    },
  })),
  hosts: partsBut(absent),
  stamps: stampsOf(present(absent)),
});
const titled = (title: string): PrIdentity => ({
  title,
  state: "OPEN",
  isDraft: false,
  headRefName: "smoke",
  asOf: new Date().toISOString(),
});

const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);
const refetch = (): Promise<void> => act(() => queryClient.refetchQueries({ queryKey: ["hosts"] }));
const locators = (rows: readonly { locator: string }[] | undefined): string[] =>
  (rows ?? []).map(({ locator }) => locator);
const BOTH = HOSTS.map((host) => smokeOn(host).locator);

beforeEach(() => {
  sent = [];
  answers = {};
  hostsSaid = null;
  hostsWait = 0;
  queryClient.clear();
  seed(signedIn(DOTCOM), signedIn(GHE));
  resetUi({ booted: true, pr: null, tabs: [], identities: {} });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      sent.push({ path, body });
      if (isHostsUrl(path)) {
        const said = hostsSaid?.() ?? heldHosts()!.hosts.map(({ entry }) => entry);
        if (hostsWait > 0) await new Promise((resolve) => setTimeout(resolve, hostsWait));
        return Response.json(hostsAnswer(...said));
      }
      const answer = Object.entries(answers).find(([route]) => path.split("?")[0] === route)?.[1];
      if (answer === undefined) return Response.json({ code: "not-stubbed" }, { status: 404 });
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the route's own body
      return Response.json(await answer(body as never));
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  queryClient.clear();
  vi.unstubAllGlobals();
});

it("recents: a late server keeps what it last gave, also in a finder opened again", async () => {
  let absent: string[] = [];
  answers["/api/lists/recent"] = () => recentsBut(absent);
  const first = renderHook(useRecentPrs, { wrapper });
  await waitFor(() => expect(locators(first.result.current.data?.rows)).toEqual(BOTH));
  first.unmount();
  absent = [GHE];
  await act(() => queryClient.invalidateQueries({ queryKey: ["hosts"] }));
  const again = renderHook(useRecentPrs, { wrapper });
  await waitFor(() => expect(sentTo("/api/lists/recent")).toHaveLength(2));
  await refetch();
  expect(locators(again.result.current.data?.rows)).toEqual(BOTH);
  // Its return takes nothing of the other's.
  absent = [DOTCOM];
  await refetch();
  expect(locators(again.result.current.data?.rows).toSorted()).toEqual(BOTH.toSorted());
});

it("a late server is asked again as soon as the answer says", async () => {
  let absent = [GHE];
  answers["/api/lists/recent"] = () => recentsBut(absent, 30);
  const { result } = renderHook(useRecentPrs, { wrapper });
  await waitFor(() => expect(locators(result.current.data?.rows)).toEqual([BOTH[0]]));
  absent = [];
  await waitFor(() => expect(locators(result.current.data?.rows)).toEqual(BOTH));
});

it("a search keeps what a late server last found for the same words, and no other words'", async () => {
  let absent: string[] = [];
  answers["/api/lists/search"] = ({ q }) => foundBut(absent, q);
  const { result, rerender } = renderHook(({ q }) => usePrSearch(q, "all"), {
    wrapper,
    initialProps: { q: "one" },
  });
  const found = (): (string | undefined)[] =>
    (result.current.data?.rows ?? []).map((pr) => pr.title);
  await waitFor(() => expect(found()).toEqual(["one", "one"]));
  absent = [GHE];
  await refetch();
  expect(found()).toEqual(["one", "one"]);
  rerender({ q: "two" });
  await waitFor(() => expect(result.current.isPlaceholderData).toBe(false));
  expect(found()).toEqual(["two"]);
});

it("a newer keystroke cancels the search before it", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      if (path === "/api/lists/search") signals.push(init?.signal);
      return new Promise(() => {});
    }),
  );
  const { rerender } = renderHook(({ q }) => usePrSearch(q, "all"), {
    wrapper,
    initialProps: { q: "o" },
  });
  await waitFor(() => expect(signals).toHaveLength(1));
  rerender({ q: "on" });
  await waitFor(() => expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]));
});

it("the last words' matches, shown while others are typed, go with their account", async () => {
  answers["/api/lists/search"] = ({ q }) =>
    q === "one" ? foundBut([]) : new Promise<ListsSearchPayload>(() => {});
  const { result, rerender } = renderHook(({ q }) => usePrSearch(q, "all"), {
    wrapper,
    initialProps: { q: "one" },
  });
  await waitFor(() => expect(locators(result.current.data?.rows)).toEqual(BOTH));
  const answered = prSearchKey("all", "one");
  rerender({ q: "two" });
  expect(locators(result.current.data?.rows)).toEqual(BOTH);
  // Nothing in the cache holds them any more, so no account's change reaches them there.
  queryClient.removeQueries({ queryKey: answered });
  await act(async () => seed(signedIn(DOTCOM), signedIn(GHE, "mona.2")));
  rerender({ q: "three" });
  await waitFor(() => expect(locators(result.current.data?.rows)).toEqual([BOTH[0]]));
});

it("one PR's activity read as an account that has moved meanwhile is not taken", async () => {
  answers["/api/lists/activity"] = () => ({
    ...activityBut([]),
    stamps: stampsNow().map((stamp) =>
      stamp.host === GHE ? { ...stamp, revision: "someone.else" } : stamp,
    ),
  });
  expect(await readActivityOf(BOTH[0]!)).toMatchObject({ headOid: DOTCOM });
  expect(await readActivityOf(BOTH[1]!)).toBeUndefined();
});

it.each([
  ["signed out", () => readyHost({ ...signedOutOn(GHE), revision: "nobody.1" })],
  ["switched", () => signedIn(GHE, "mona.2")],
])(
  "what an account read is gone once it is %s, and the other server's stays",
  async (_how, next) => {
    answers = {
      "/api/lists/search": () => foundBut([]),
      "/api/lists/recent": () => recentsBut([]),
      "/api/lists/activity": () => activityBut([]),
    };
    const tabs = HOSTS.map((host) => smokeOn(host));
    const { result } = renderHook(
      () => ({
        recents: locators(useRecentPrs().data?.rows),
        found: locators(usePrSearch("smoke", "all").data?.rows),
        activity: Object.keys(useActivity(tabs).data ?? {}),
      }),
      { wrapper },
    );
    await waitFor(() =>
      expect(result.current).toEqual({ recents: BOTH, found: BOTH, activity: BOTH }),
    );
    // Nothing answers any more: what is shown is what was held.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    await act(async () => {
      seed(signedIn(DOTCOM), next());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const [kept] = BOTH;
    expect(result.current).toEqual({ recents: [kept], found: [kept], activity: [kept] });
  },
);

it("what was seen of the open tab stands while its activity is read again for another account", async () => {
  const tabs = HOSTS.map((host) => smokeOn(host));
  resetUi({ booted: true, pr: tabs[0]!, tabs, identities: {} });
  answers["/api/lists/activity"] = () => activityBut([]);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  render(<SessionTelemetry />, { wrapper });
  const seenAt = (): string | undefined => useUi.getState().lastSeen[BOTH[0]!]?.seenAt;
  await waitFor(() => expect(seenAt()).toBeDefined());
  const before = seenAt()!;
  answers = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
  await act(async () => {
    seed(signedIn(DOTCOM), signedIn(GHE, "mona.2"));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(seenAt()! >= before).toBe(true);
});

it("a title read as an account that has moved meanwhile never reaches its tab", async () => {
  const tabs = HOSTS.map((host) => smokeOn(host));
  resetUi({ booted: true, pr: null, tabs, identities: {} });
  answers["/api/lists/identity"] = ({ prs }) => ({
    identities: prs.map((locator) => {
      const host = HOSTS.find((name) => locator.startsWith(`${name}/`))!;
      return { locator, ...readAs(host), identity: titled(`Title on ${host}`) };
    }),
    refs: [],
    hosts: partsBut([]).map((said) => ({ ...said, remote: { status: "ok" } })),
    // The account of the second server is another one than the page knows.
    stamps: stampsNow().map((stamp) =>
      stamp.host === GHE ? { ...stamp, revision: "someone.else" } : stamp,
    ),
  });
  renderHook(() => useTabIdentities(tabs), { wrapper });
  await waitFor(() =>
    expect(useUi.getState().identities[BOTH[0]!]?.title).toBe(`Title on ${DOTCOM}`),
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(useUi.getState().identities[BOTH[1]!]).toBeUndefined();
});

it("the tabs' titles are asked in one request, again when the first server's next attempt is", async () => {
  const tabs = HOSTS.map((host) => smokeOn(host));
  resetUi({ booted: true, pr: null, tabs, identities: {} });
  answers["/api/lists/identity"] = () => ({
    identities: [],
    refs: [],
    hosts: [
      { host: DOTCOM, status: "ok", remote: { status: "ok" } },
      { host: GHE, status: "loading", retryAfterMs: 30 },
    ],
    stamps: stampsOf([DOTCOM]),
  });
  renderHook(() => useTabIdentities(tabs), { wrapper });
  await waitFor(() => expect(sentTo("/api/lists/identity").length).toBeGreaterThan(1));
  expect(sentTo("/api/lists/identity")[0]).toEqual({ prs: BOTH.toSorted(), refs: [] });
});

it("a #12 in a PR's text is asked of the PR's own server, once when none answers it", async () => {
  const pr = smokeOn(GHE);
  resetUi({ booted: true, routeSettled: true, pr, tabs: [pr] });
  const session = makeSession();
  queryClient.setQueryData(sessionKey(pr), {
    ...session,
    pr: { ...session.pr, body: "Fixes #12, unlike #13" },
  });
  answers["/api/lists/identity"] = ({ refs }) => ({
    identities: [],
    refs: refs.map(({ host }) => ({ host, text: "octo/smoke#12", as: [accountOn(host)] })),
    hosts: [{ host: GHE, status: "ok", remote: { status: "ok" } }],
    stamps: stampsOf([GHE]),
  });
  const { result } = renderHook(() => useConfirmedPulls(pr), { wrapper });
  await waitFor(() => expect([...result.current]).toEqual(["octo/smoke#12"]));
  expect(sentTo("/api/lists/identity")).toEqual([
    { prs: [], refs: [{ host: GHE, texts: ["octo/smoke#12", "octo/smoke#13"] }] },
  ]);
  await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
  expect(sentTo("/api/lists/identity")).toHaveLength(1);
});

it("the usage report is read again when any server's account changes", async () => {
  renderHook(useUsage, { wrapper });
  await waitFor(() => expect(sentTo("/api/usage")).toHaveLength(1));
  await act(async () => seed(signedIn(DOTCOM), signedIn(GHE, "mona.2")));
  await waitFor(() => expect(sentTo("/api/usage")).toHaveLength(2));
});

// Two accounts on one server: what moves with the one that isn't the default.
const WORK = "github:github.com:work";
interface WorkAccount {
  revision: string | null;
  loading?: true;
  status?: "available" | "needs-sign-in";
}
/** github.com with octocat, its default account, and work as `work` says. */
const withWork = (
  { revision, loading, status = "available" }: WorkAccount,
  octocats = `${DOTCOM}.1`,
): HostEntry => {
  const auth = authOn(DOTCOM, LOGINS[DOTCOM]!, { revision: octocats });
  const identities = [
    ...(auth.identities ?? []),
    { identityKey: WORK, login: "work", source: "gh" as const, status, confirmed: true },
  ];
  return withRevision(readyHost({ ...auth, identities }), WORK, { revision, loading });
};

/**
 * purr with those two accounts, asked by everything that shows a list: two tabs, the second of them
 * work's, and the finder, whose recents have a PR of each and whose search has octocat's alone.
 */
const openWithWork = (others: readonly HostEntry[], first: WorkAccount) => {
  const tabs = [smokeOn(DOTCOM, 1), smokeOn(DOTCOM, 2)];
  const own = tabs[0]!.locator;
  const works = tabs[1]!.locator;
  resetUi({ booted: true, pr: null, tabs, identities: {} });
  const server = { work: first, contextLoads: false };
  hostsSaid = () => [withWork(server.work), ...others];
  void adoptHosts(hostsAnswer(...hostsSaid()));
  const octocat = accountOn(DOTCOM);
  /** An answer read as both; reading as an account that isn't loaded starts to load it. */
  const asBoth = <T,>(make: (as: (locator: string) => string[]) => T) => {
    if (server.contextLoads && server.work.revision === null) {
      server.work = { revision: "work.1", loading: true };
    }
    const { revision, status } = server.work;
    const readsAsWork = status !== "needs-sign-in";
    return {
      ...make((locator) => [locator === works ? WORK : octocat]),
      hosts: [{ host: DOTCOM, status: "ok" as const, remote: { status: "ok" as const } }],
      stamps: [
        { host: DOTCOM, identityKey: octocat, revision: `${DOTCOM}.1` },
        ...(readsAsWork ? [{ host: DOTCOM, identityKey: WORK, revision: revision! }] : []),
      ],
    };
  };
  const readable = (): string[] => (server.work.status === "needs-sign-in" ? [own] : [own, works]);
  answers = {
    "/api/lists/identity": () =>
      asBoth((as) => ({
        identities: readable().map((locator) => ({
          locator,
          host: DOTCOM,
          as: as(locator),
          identity: titled("Smoke"),
        })),
        refs: [],
      })),
    "/api/lists/activity": () =>
      asBoth((as) => ({
        activity: readable().map((locator) => ({
          locator,
          host: DOTCOM,
          as: as(locator),
          activity: {
            updatedAt: "2026-09-01T00:00:00Z",
            headOid: locator,
            checksOverall: "success" as const,
            events: [],
          },
        })),
      })),
    "/api/lists/recent": () =>
      asBoth((as) => ({
        prs: tabs
          .filter(({ locator }) => readable().includes(locator))
          .map((pr) => ({ ...pr, as: as(pr.locator), source: "session" as const })),
      })),
    "/api/lists/search": () => ({
      ...foundBut([GHE]),
      remotes: [{ host: DOTCOM, remote: { status: "ok" } }],
      stamps: [{ host: DOTCOM, identityKey: octocat, revision: `${DOTCOM}.1` }],
    }),
  };
  return { server, tabs, own, works };
};
const openFinder = () =>
  renderHook(
    () => ({
      recents: locators(useRecentPrs().data?.rows),
      found: locators(usePrSearch("smoke", "all").data?.rows),
    }),
    { wrapper },
  );
const openTabs = (tabs: PrRefPayload[]) =>
  renderHook(
    () => {
      useTabIdentities(tabs);
      useUsage();
      return Object.keys(useActivity(tabs).data ?? {});
    },
    { wrapper },
  );
/** How often each was asked for since the last count. */
const counted = () => {
  const requests = sent.splice(0).map(({ path }) => path.split("?")[0]!);
  const of = (route: string): number => requests.filter((path) => path === route).length;
  return {
    host: requests.filter(isHostsUrl).length,
    titles: of("/api/lists/identity"),
    activity: of("/api/lists/activity"),
    usage: of("/api/usage"),
    recents: of("/api/lists/recent"),
    search: of("/api/lists/search"),
  };
};
const NONE_ASKED = { host: 0, titles: 0, activity: 0, usage: 0, recents: 0, search: 0 };
const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 40)));
/** purr announced a change of an account, which has the page read that server again. */
const announced = () => act(() => rereadHost(DOTCOM));

it("one server: an account known by a new revision has only what was read as it asked again", async () => {
  const { server, tabs, own, works } = openWithWork([], { revision: "work.1" });
  const shown = openTabs(tabs);
  const finder = openFinder();
  await settled();
  expect(counted()).toEqual({ host: 0, titles: 1, activity: 1, usage: 1, recents: 1, search: 1 });
  expect(shown.result.current).toEqual([own, works]);
  expect(finder.result.current).toEqual({ recents: [own, works], found: [own] });

  server.work = { revision: "work.2" };
  await announced();
  await settled();
  expect(counted()).toEqual({ ...NONE_ASKED, host: 1, titles: 1, activity: 1, recents: 1 });
  expect(shown.result.current).toEqual([own, works]);
  expect(finder.result.current).toEqual({ recents: [own, works], found: [own] });
});

it("one server: lists that have nothing of an account aren't asked again when it moves", async () => {
  const { server, tabs, own } = openWithWork([], { revision: "work.1" });
  const [first] = tabs;
  answers["/api/lists/identity"] = () => ({
    identities: [{ locator: own, ...readAs(DOTCOM), identity: titled("Smoke") }],
    refs: [],
    hosts: [{ host: DOTCOM, status: "ok", remote: { status: "ok" } }],
    stamps: stampsNow(),
  });
  answers["/api/lists/activity"] = () => ({ ...activityBut([GHE]), stamps: stampsNow() });
  answers["/api/lists/recent"] = () => ({ ...recentsBut([GHE]), stamps: stampsNow() });
  openTabs([first!]);
  openFinder();
  await settled();
  counted();
  for (const revision of ["work.2", null, "work.3"]) {
    server.work = { revision };
    await announced();
    await settled();
    expect(counted()).toEqual({ ...NONE_ASKED, host: 1 });
  }
});

it("one server: a tab of an account that isn't loaded yet is asked for once, as it loads and once it has", async () => {
  const { server, tabs, own, works } = openWithWork([], { revision: null });
  server.contextLoads = true;
  // The titles arrive while the server is read again for the activity's sake.
  const { "/api/lists/identity": titles } = answers;
  answers["/api/lists/identity"] = async (body) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return await titles!(body);
  };
  hostsWait = 20;
  const shown = openTabs(tabs);
  await settled();
  expect(counted()).toEqual({ ...NONE_ASKED, host: 1, titles: 1, activity: 1, usage: 1 });
  expect(shown.result.current).toEqual([own, works]);

  server.work = { revision: "work.1" };
  await announced();
  await settled();
  expect(counted()).toEqual({ ...NONE_ASKED, host: 1 });
  expect(shown.result.current).toEqual([own, works]);
});

it("one server: with a second account signed out its rows go at once, and only their lists are asked again", async () => {
  const { server, tabs, own, works } = openWithWork([], { revision: "work.1" });
  const shown = openTabs(tabs);
  const finder = openFinder();
  await settled();
  counted();
  expect(finder.result.current).toEqual({ recents: [own, works], found: [own] });
  // Held back, so what shows is what is left of the last answers.
  const answered = answers;
  const held = Promise.withResolvers<void>();
  answers = Object.fromEntries(
    Object.entries(answered).map(([route, answer]) => [
      route,
      async (body: never) => {
        await held.promise;
        return await answer(body);
      },
    ]),
  );
  server.work = { revision: "work.2", status: "needs-sign-in" };
  await announced();
  await settled();
  expect(shown.result.current).toEqual([own]);
  expect(finder.result.current).toEqual({ recents: [own], found: [own] });
  held.resolve();
  await settled();
  expect(counted()).toEqual({ ...NONE_ASKED, host: 1, titles: 1, activity: 1, recents: 1 });
  expect(shown.result.current).toEqual([own]);
  expect(finder.result.current).toEqual({ recents: [own], found: [own] });
});

it.each<[string, WorkAccount]>([
  ["signed out", { revision: "work.2", status: "needs-sign-in" }],
  ["was removed and added again, not loaded since", { revision: null }],
  ["changed while it still loads", { revision: "work.2", loading: true }],
])("an answer on its way as an account %s has nothing of it shown", async (_how, next) => {
  const { server, tabs, own, works } = openWithWork([], { revision: null });
  const late = {
    ...activityBut([GHE]),
    activity: [own, works].map((locator) => ({
      locator,
      host: DOTCOM,
      as: [locator === works ? WORK : accountOn(DOTCOM)],
      activity: activityBut([GHE]).activity[0]!.activity,
    })),
    stamps: [...stampsOf([DOTCOM]), { host: DOTCOM, identityKey: WORK, revision: "work.1" }],
  };
  const held = Promise.withResolvers<void>();
  answers["/api/lists/activity"] = async () => {
    await held.promise;
    return late;
  };
  const shown = openTabs(tabs);
  await settled();
  server.work = next;
  await announced();
  held.resolve();
  await settled();
  expect(shown.result.current).toEqual([own]);
});

it("two servers: an account that moves on one has no list asked again that has nothing of it", async () => {
  const { server, tabs, own, works } = openWithWork([signedIn(GHE)], { revision: "work.1" });
  answers["/api/lists/recent"] = () => recentsBut([]);
  const shown = openTabs(tabs);
  const finder = openFinder();
  await settled();
  counted();
  server.work = { revision: "work.2" };
  await announced();
  await settled();
  expect(counted()).toEqual({ ...NONE_ASKED, host: 1, titles: 1, activity: 1 });
  expect(shown.result.current).toEqual([own, works]);
  expect(finder.result.current).toEqual({ recents: BOTH, found: [own] });
});

it("a late server's short wait ends with an answer that failed", async () => {
  const late = [{ host: GHE, status: "loading" as const, retryAfterMs: 20 }];
  answers = {
    "/api/lists/recent": () => ({ ...recentsBut([GHE]), hosts: late }),
    "/api/lists/activity": () => ({ ...activityBut([GHE]), hosts: late }),
    "/api/lists/search": () => ({
      ...foundBut([GHE]),
      remotes: [{ host: GHE, remote: { status: "loading", retryAfterMs: 20 } }],
    }),
  };
  openFinder();
  renderHook(() => useActivity(HOSTS.map((host) => smokeOn(host))), { wrapper });
  await waitFor(() => expect(sentTo("/api/lists/search").length).toBeGreaterThan(1));
  // 404 is final: no quick retries of its own.
  answers = {};
  await settled();
  counted();
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 200)));
  expect(counted()).toEqual(NONE_ASKED);
});

it("a list that lost rows while another server loaded is asked again once its key is back", async () => {
  const { server, tabs, own, works } = openWithWork([signedIn(GHE)], { revision: "work.1" });
  const finder = openFinder();
  await settled();
  expect(finder.result.current.recents).toEqual([own, works]);
  const say = (other: HostEntry) =>
    act(async () => void adoptHosts(hostsAnswer(withWork(server.work), other)));
  await say(loadingHost(GHE));
  await settled();
  server.work = { revision: "work.2" };
  await say(loadingHost(GHE));
  await settled();
  counted();
  await say(signedIn(GHE));
  await settled();
  expect(counted().recents).toBe(1);
  expect(finder.result.current.recents).toEqual(tabs.map(({ locator }) => locator));
});

it("what was read as an account that changes while it still loads goes at once", async () => {
  const { server, tabs, own, works } = openWithWork([], { revision: "work.1", loading: true });
  const shown = openTabs(tabs);
  await settled();
  expect(shown.result.current).toEqual([own, works]);
  answers["/api/lists/activity"] = () => new Promise(() => {});
  server.work = { revision: "work.2", loading: true };
  await announced();
  await settled();
  expect(shown.result.current).toEqual([own]);
});

it("the dashboard, whose key goes by every account, is asked for once when one moves", async () => {
  const { server, tabs } = openWithWork([], { revision: "work.1" });
  const row: BrowsePrRow = {
    ...tabs[1]!,
    as: [WORK],
    title: "Smoke",
    branch: "smoke",
    author: "octocat",
    state: "OPEN",
    isDraft: false,
    source: "search",
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-01T00:00:00Z",
    closedAt: null,
    mergedAt: null,
    headRefName: "smoke",
    baseRefName: "main",
    reviewDecision: null,
    checks: null,
    mergeable: "MERGEABLE",
    commentsCount: 0,
    labels: [],
    reviewRequests: [],
    latestReviews: [],
    lastCommitAt: null,
  };
  const browsed = (): ListsBrowsePayload => ({
    rows: [row],
    total: 1,
    stamps: stampsNow(),
    sources: [],
    hosts: [{ host: DOTCOM, status: "ok", remote: { status: "ok" } }],
  });
  answers["/api/lists/browse"] = browsed;
  const params: BrowseParams = {
    scope: "all",
    filter: "author",
    state: "open",
    sort: "updated-desc",
    recentlyClosed: false,
    unresolvedThreads: false,
  };
  const inbox = renderHook(() => useBrowsePrs(params, false), { wrapper });
  await settled();
  expect(sentTo("/api/lists/browse")).toHaveLength(1);
  expect(inbox.result.current.data?.rows).toHaveLength(1);
  sent = [];
  server.work = { revision: "work.2" };
  await announced();
  await settled();
  expect(sentTo("/api/lists/browse")).toHaveLength(1);
  expect(inbox.result.current.data?.rows).toHaveLength(1);

  // What stands in while the default account's are read goes too, as the account signs out.
  answers["/api/lists/browse"] = () => new Promise(() => {});
  const say = (work: WorkAccount) =>
    act(async () => void adoptHosts(hostsAnswer(withWork(work, "octocat.2"))));
  await say(server.work);
  await settled();
  expect(inbox.result.current.data?.rows).toHaveLength(1);
  await say({ revision: "work.3", status: "needs-sign-in" });
  await settled();
  expect(inbox.result.current.data?.rows ?? []).toEqual([]);
});

it("a poll that is the first to tell of an account's change is taken as it is, not asked again", async () => {
  const { server, tabs, own, works } = openWithWork([], { revision: "work.1" });
  const shown = openTabs(tabs);
  await settled();
  counted();
  server.work = { revision: "work.2" };
  await act(() => queryClient.refetchQueries({ queryKey: activityKey(tabs) }));
  await settled();
  // The titles were read as it was before, so they are.
  expect(counted()).toEqual({ ...NONE_ASKED, host: 1, titles: 1, activity: 1 });
  expect(shown.result.current).toEqual([own, works]);
});

it.each<[string, WorkAccount, WorkAccount]>([
  ["signs out", { revision: "work.1" }, { revision: "work.2", status: "needs-sign-in" }],
  [
    "changes while it still loads",
    { revision: "work.1", loading: true },
    { revision: "work.2", loading: true },
  ],
])(
  "rows that stand in while the default account's are read go at once as their own %s",
  async (_how, first, next) => {
    const { tabs, works } = openWithWork([], first);
    const found = answers["/api/lists/search"]!;
    // The finder's matches are work's too, and other words are typed before they are answered.
    const worksRow = { ...tabs[1]!, as: [WORK], title: "Smoke", source: "search" as const };
    answers["/api/lists/search"] = async (body) => ({
      ...(await found(body)),
      prs: [{ ...worksRow, searchRank: 0 }],
      stamps: [{ host: DOTCOM, identityKey: WORK, revision: "work.1" }],
    });
    const activity = renderHook(() => Object.keys(useActivity(tabs).data ?? {}), { wrapper });
    const recents = renderHook(() => locators(useRecentPrs().data?.rows), { wrapper });
    const search = renderHook(({ q }) => locators(usePrSearch(q, "all").data?.rows), {
      wrapper,
      initialProps: { q: "smoke" },
    });
    await settled();
    const never = () => new Promise<never>(() => {});
    answers = {
      "/api/lists/activity": never,
      "/api/lists/recent": never,
      "/api/lists/search": never,
    };
    const say = (work: WorkAccount) =>
      act(async () => void adoptHosts(hostsAnswer(withWork(work, "octocat.2"))));
    await say(first);
    search.rerender({ q: "smoked" });
    await settled();
    const shown = () => [activity, recents, search].map(({ result }) => result.current);
    // Octocat's own are gone with its old revision; work's stand in.
    expect(shown()).toEqual([[works], [works], [works]]);
    counted();
    await say(next);
    await settled();
    expect(shown()).toEqual([[], [], []]);
    expect(counted()).toEqual(NONE_ASKED);
  },
);
