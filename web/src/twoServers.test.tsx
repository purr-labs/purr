// Two servers in use at once, github.com and an Enterprise one, each with an `octo/smoke#1`: every
// surface asks the change's own server, and one that belongs to no change asks them all.

import { memo, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  prApiPath,
  type ClonePayload,
  type ConnectivityPayload,
  type HostEntry,
  type PrRefPayload,
} from "@purr/api-types";

import { refreshPr } from "./actions.ts";
import { askDraft, editDraft, useAskDraft } from "./ask.ts";
import { useCloneBusyRetry } from "./App.tsx";
import { ActingAs } from "./components/ActingAs.tsx";
import { Avatar } from "./components/Avatar.tsx";
import { HeaderSettingsSlot } from "./components/HeaderSettingsSlot.tsx";
import { Help } from "./components/Help.tsx";
import { HistoryIndicator } from "./components/HistoryIndicator.tsx";
import { HovercardBody } from "./components/Hovercard.tsx";
import { Keybar } from "./components/Keybar.tsx";
import { BrowseIdentityFilter, IdentityTags } from "./components/multiIdentityUi.tsx";
import { OfflineIndicator, useGithubReachable } from "./components/OfflineIndicator.tsx";
import { PrRevisionProvider } from "./components/PrRevisionProvider.tsx";
import { RenderedMarkdown } from "./components/RenderedMarkdown.tsx";
import { NEW_QUESTION } from "./lib/askDrafts.ts";
import { handleAiChanged, handleFormattingUpdated, handleMoveIndexUpdated } from "./lib/events.ts";
import { presenceActingOf } from "./lib/presence.ts";
import { hostReadScope, prReadScope } from "./lib/prRef.ts";
import { HostReadScope, useReadScope } from "./lib/readScope.tsx";
import { queryClient } from "./queryClient.ts";
import { useAiConversations } from "./queries/ai.ts";
import { useClone } from "./queries/clone.ts";
import { prefetchHighlights } from "./queries/highlight.ts";
import { cloneKey, repoMovesKey, repoSymbolsKey } from "./queries/keys.ts";
import { useArmClonePoll } from "./queries/lineHistory.ts";
import { useUserProfile } from "./queries/userProfile.ts";
import { deleteTabGroup, openExclusiveModal, openTab, upsertTabIdentity, useUi } from "./store.ts";
import { fakeAiServer, openedByPurr } from "./test/aiFixtures.ts";
import {
  capabilitiesWith,
  makeConnectivity,
  makeSession,
  resetUi,
  seedSession,
  testRef,
} from "./test/fixtures.tsx";
import {
  authOn,
  loadingHost,
  OTHER_HOST as GHE,
  readyHost,
  seedHosts,
  signedOutOn,
  TEST_HOST as DOTCOM,
} from "./test/hosts.ts";

const smokeOn = (host: string, number = 1): PrRefPayload => ({
  ...testRef(number, { repoPath: "octo/smoke", locator: `${host}/smoke/${number}` }),
  host,
});
const onDotcom = smokeOn(DOTCOM);
const onGhe = smokeOn(GHE);

const dotcom = (over?: Parameters<typeof authOn>[2], connection?: ConnectivityPayload): HostEntry =>
  readyHost(authOn(DOTCOM, "octocat", over), connection);
const ghe = (over?: Parameters<typeof authOn>[2], connection?: ConnectivityPayload): HostEntry =>
  readyHost(authOn(GHE, "mona", over), connection);

const OFFLINE = makeConnectivity({ online: false });

const show = (ui: ReactNode): HTMLElement =>
  render(
    <QueryClientProvider client={queryClient}>
      <PrRevisionProvider>{ui}</PrRevisionProvider>
    </QueryClientProvider>,
  ).container;

const settled = (change: () => void): Promise<void> =>
  act(async () => {
    change();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

beforeEach(() => {
  resetUi({ booted: true, pr: null, tabs: [], lastReviewRef: null });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a PR's links, avatars, mentions and accounts are its own server's", () => {
  const Everything = (): ReactNode => (
    <>
      <Avatar login="alice" />
      <HovercardBody subject={{ login: "dependabot", kind: "bot" }} />
      <RenderedMarkdown
        text="@alice, see #7"
        incarnation={null}
        source="published"
        containerRef={() => {}}
      />
      <ActingAs pr={useUi((state) => state.pr)} />
    </>
  );
  const seen = (container: HTMLElement) => ({
    avatar: container.querySelector("img")?.getAttribute("src"),
    links: [...container.querySelectorAll<HTMLAnchorElement>("a[href]")].map(
      (link) => new URL(link.href).origin,
    ),
    as: container.querySelector("[data-acting-as]")?.textContent,
  });

  it.each([
    [onDotcom, "https://github.com", "as @octocat"],
    [onGhe, "https://ghe.example.com", "as @mona"],
  ])("%o", (pr, origin, as) => {
    seedHosts(dotcom(), ghe());
    seedSession(queryClient, pr, makeSession({ repo: "octo/smoke" }));
    resetUi({ booted: true, pr, tabs: [onDotcom, onGhe] });
    const shown = seen(show(<Everything />));
    expect(shown.avatar).toBe(`${origin}/alice.png?size=40`);
    expect(shown.links.length).toBeGreaterThanOrEqual(3);
    expect(new Set(shown.links)).toEqual(new Set([origin]));
    expect(shown.as).toBe(as);
  });

  it("they stand while its server loads again", async () => {
    seedHosts(dotcom(), ghe());
    seedSession(queryClient, onGhe, makeSession({ repo: "octo/smoke" }));
    resetUi({ booted: true, pr: onGhe, tabs: [onGhe] });
    const container = show(<Everything />);
    const before = seen(container);
    expect(before.as).toBe("as @mona");
    await settled(() => seedHosts(dotcom(), loadingHost(GHE)));
    expect(seen(container)).toEqual(before);
  });

  it.each([
    ["is loading for the first time", { phase: "loading" as const }],
    ["couldn't be started", { phase: "failed" as const, error: "unreachable" }],
  ])("they stand while its server %s", (_name, state) => {
    seedHosts(dotcom(), { ...loadingHost(GHE), state });
    seedSession(queryClient, onGhe, makeSession({ repo: "octo/smoke" }));
    resetUi({ booted: true, pr: onGhe, tabs: [onGhe] });
    const shown = seen(show(<Everything />));
    expect(shown.avatar).toBe("https://ghe.example.com/alice.png?size=40");
    expect(new Set(shown.links)).toEqual(new Set(["https://ghe.example.com"]));
  });

  it("an avatar outside the app's root is of its own server too", () => {
    seedHosts(dotcom(), loadingHost(GHE));
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <HostReadScope host={GHE}>
          <Avatar login="alice" />
        </HostReadScope>
      </QueryClientProvider>,
    );
    expect(container.querySelector("img")?.src).toMatch(/^https:\/\/ghe\.example\.com\/alice/);
  });

  it("the only server's wait for its first answer", async () => {
    seedHosts(loadingHost(DOTCOM));
    seedSession(queryClient, onDotcom, makeSession({ repo: "octo/smoke" }));
    resetUi({ booted: true, pr: onDotcom, tabs: [onDotcom] });
    const container = show(<Everything />);
    expect(seen(container)).toMatchObject({ avatar: undefined, links: [] });
    await settled(() => seedHosts(dotcom()));
    expect(seen(container).avatar).toBe("https://github.com/alice.png?size=40");
  });

  it("a PR on a server that isn't listed has none, nor the only server's", () => {
    seedHosts(dotcom());
    resetUi({ booted: true, pr: onGhe, tabs: [onGhe] });
    const container = show(<Everything />);
    expect(seen(container)).toEqual({ avatar: undefined, links: [], as: undefined });
  });

  it("a PR whose server isn't said has no links, and no server is guessed", () => {
    seedHosts(dotcom(), ghe());
    const { host: _host, ...unsaid } = onGhe;
    resetUi({ booted: true, pr: unsaid, tabs: [unsaid] });
    const container = show(<Everything />);
    expect(container.querySelector("img")).toBeNull();
    expect([...container.querySelectorAll("a[href]")]).toEqual([]);
    expect(container.querySelector("[data-acting-as]")).toBeNull();
  });
});

describe("with one server, what reads a PR's scope renders once", () => {
  const { host: _host, ...unsaid } = onDotcom;
  let renders = 0;
  const Reader = memo(function Reader(): ReactNode {
    useReadScope();
    renders += 1;
    return null;
  });

  it.each([
    ["saved before tabs had a server", unsaid],
    ["opened by its locator alone", { locator: onDotcom.locator }],
  ])("a PR %s learns it", async (_name, pr) => {
    renders = 0;
    seedHosts(dotcom());
    resetUi({ booted: true, pr, tabs: [pr] });
    show(<Reader />);
    expect(renders).toBe(1);
    await settled(() => useUi.setState({ pr: onDotcom, tabs: [onDotcom] }));
    expect(renders).toBe(1);
  });

  it("the server becomes known, then its accounts", async () => {
    renders = 0;
    queryClient.clear();
    resetUi({ booted: true, pr: onDotcom, tabs: [onDotcom] });
    show(<Reader />);
    await settled(() => seedHosts(loadingHost(DOTCOM)));
    await settled(() => seedHosts(dotcom()));
    expect(renders).toBe(1);
  });
});

describe('"signed out" is said once no server has an account that can act', () => {
  const Header = (): ReactNode => (
    <>
      <HeaderSettingsSlot />
      <Keybar />
    </>
  );
  const said = (container: HTMLElement) => ({
    guide: container.querySelector("[data-guide-pill]") !== null,
    keys: container.querySelector("[data-keybar]") !== null,
  });
  const signedIn = { guide: true, keys: true };
  const signedOut = { guide: false, keys: false };

  it.each([
    ["the first is signed out", [readyHost(signedOutOn(DOTCOM)), ghe()], signedIn],
    ["the second is", [dotcom(), readyHost(signedOutOn(GHE))], signedIn],
    ["both are", [readyHost(signedOutOn(DOTCOM)), readyHost(signedOutOn(GHE))], signedOut],
    [
      "one is, the other isn't known yet",
      [readyHost(signedOutOn(DOTCOM)), loadingHost(GHE)],
      signedIn,
    ],
    [
      "both defaults are, another account of one can act",
      [
        readyHost(signedOutOn(DOTCOM)),
        ghe({ state: "signed-out", reason: "none", login: null, anyCanAct: true }),
      ],
      signedIn,
    ],
  ])("%s", (_name, hosts, expected) => {
    seedHosts(...hosts);
    resetUi({ booted: true, pr: null, tabs: [], showKeybar: true, showDiscoveryHints: true });
    expect(said(show(<Header />))).toEqual(expected);
  });

  it("a server that loads again isn't signed out", async () => {
    seedHosts(readyHost(signedOutOn(DOTCOM)), ghe());
    resetUi({ booted: true, pr: null, tabs: [], showKeybar: true, showDiscoveryHints: true });
    const container = show(<Header />);
    await settled(() => seedHosts(readyHost(signedOutOn(DOTCOM)), loadingHost(GHE)));
    expect(said(container)).toEqual(signedIn);
  });
});

describe("accounts are counted over every server", () => {
  const keys = [`github:${DOTCOM}:octocat`, `github:${GHE}:octocat`];
  const sameLogin = (): HostEntry => readyHost(authOn(GHE, "octocat"));
  const tagsOf = (container: HTMLElement): string[] =>
    [...container.querySelectorAll("[data-identity-tag]")].map((tag) => tag.textContent ?? "");

  it("two accounts of the same login name their server, in the account column and the filter", () => {
    seedHosts(dotcom(), sameLogin());
    const container = show(
      <>
        <IdentityTags identityKeys={keys} />
        <BrowseIdentityFilter
          sources={keys.map((identityKey) => ({ identityKey, status: "ok" as const }))}
          selected={null}
          onChange={() => {}}
        />
      </>,
    );
    expect(tagsOf(container)).toEqual(["octocat on github.com", "octocat on ghe.example.com"]);
    const filter = screen.getByRole("group", { name: "Identity" });
    expect([...filter.querySelectorAll("[data-identity-user]")].map((b) => b.textContent)).toEqual([
      "octocat on github.com",
      "octocat on ghe.example.com",
    ]);
  });

  it("two logins are told apart by themselves", () => {
    seedHosts(dotcom(), ghe());
    const container = show(<IdentityTags identityKeys={[keys[0]!, `github:${GHE}:mona`]} />);
    expect(tagsOf(container)).toEqual(["octocat", "mona"]);
  });

  it("a write row says the server with the login they share", () => {
    seedHosts(dotcom(), sameLogin());
    resetUi({ booted: true, pr: onGhe, tabs: [onGhe] });
    const container = show(<ActingAs pr={onGhe} />);
    expect(container.querySelector("[data-acting-as]")?.textContent).toBe(
      "as @octocat on ghe.example.com",
    );
  });

  it("one account on each is two: what a tab acts as is told to the server", () => {
    const acting = { [onGhe.locator]: `github:${GHE}:mona` };
    seedHosts(dotcom(), ghe());
    expect(presenceActingOf([onDotcom, onGhe], acting)).toEqual(acting);
    seedHosts(dotcom());
    expect(presenceActingOf([onDotcom, onGhe], acting)).toBeUndefined();
  });
});

describe("the offline indicator", () => {
  const chip = (): string | undefined =>
    document.querySelector("[data-offline-chip]")?.textContent?.trim();

  it.each([
    ["the first", [dotcom({}, OFFLINE), ghe()], "Offline: github.com"],
    ["the second", [dotcom(), ghe({}, OFFLINE)], "Offline: ghe.example.com"],
    ["both", [dotcom({}, OFFLINE), ghe({}, OFFLINE)], "Offline: github.com, ghe.example.com"],
    ["neither", [dotcom(), ghe()], undefined],
    ["the only one", [dotcom({}, OFFLINE)], "Offline"],
  ])("names the servers out of reach: %s", (_name, hosts, text) => {
    seedHosts(...hosts);
    show(<OfflineIndicator variant="landing" />);
    expect(chip()).toBe(text);
  });

  it("keeps naming a server that loads again, and says which went and came back", async () => {
    seedHosts(dotcom(), ghe());
    show(<OfflineIndicator />);
    await settled(() => seedHosts(dotcom(), ghe({}, OFFLINE)));
    expect(useUi.getState().toast?.message).toBe(
      "ghe.example.com is unreachable — comments on its PRs will be saved locally and synced later",
    );
    await settled(() => seedHosts(dotcom(), loadingHost(GHE)));
    expect(chip()).toBe("Offline: ghe.example.com");
    await settled(() => seedHosts(dotcom(), ghe()));
    expect(chip()).toBeUndefined();
    expect(useUi.getState().toast?.message).toBe("ghe.example.com is reachable again");
  });

  it("a server that is out of reach from the start hasn't just gone", async () => {
    seedHosts(dotcom(), loadingHost(GHE));
    show(<OfflineIndicator />);
    await settled(() => seedHosts(dotcom(), ghe({}, OFFLINE)));
    expect(chip()).toBe("Offline: ghe.example.com");
    expect(useUi.getState().toast).toBeNull();
    await settled(() => seedHosts(dotcom(), ghe()));
    expect(useUi.getState().toast?.message).toBe("ghe.example.com is reachable again");
  });

  it("one that goes as another comes back: both are said", async () => {
    seedHosts(dotcom({}, OFFLINE), ghe());
    show(<OfflineIndicator />);
    await settled(() => seedHosts(dotcom(), ghe({}, OFFLINE)));
    expect(useUi.getState().toast?.message).toBe(
      "ghe.example.com is unreachable — comments on its PRs will be saved locally and synced later. github.com is reachable again",
    );
  });

  it("the browser going offline takes every server along, and brings back those it took", async () => {
    seedHosts(dotcom({}, OFFLINE), ghe());
    show(<OfflineIndicator />);
    const browser = (online: boolean): Promise<void> =>
      settled(() => {
        vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
        window.dispatchEvent(new Event(online ? "online" : "offline"));
      });
    await browser(false);
    expect(useUi.getState().toast?.message).toBe(
      "ghe.example.com is unreachable — comments on its PRs will be saved locally and synced later",
    );
    await browser(true);
    expect(useUi.getState().toast?.message).toBe("ghe.example.com is reachable again");
  });

  it("a PR can merge while only the other server is out of reach", () => {
    seedHosts(dotcom({}, OFFLINE), ghe());
    const Reach = ({ pr }: { pr: PrRefPayload }): ReactNode =>
      useGithubReachable(pr.host) ? "reached" : "out of reach";
    expect(show(<Reach pr={onDotcom} />).textContent).toBe("out of reach");
    expect(show(<Reach pr={onGhe} />).textContent).toBe("reached");
  });
});

describe.each([
  ["branch", { headRefName: "feat/x" }, ["one", "two", "three", "four"]],
  ["title", {}, ["Same title", "Same title", "Same title", "Same title"]],
] as const)("tabs grouped by %s", (_by, fields, titles) => {
  const tabs = [
    [onDotcom, smokeOn(DOTCOM, 2)],
    [onGhe, smokeOn(GHE, 2)],
  ].flat();
  const open = (...at: number[]): void => {
    for (const index of at) {
      const tab = tabs[index]!;
      openTab(tab);
      upsertTabIdentity(tab, { title: titles[index]!, asOf: "2026-09-20T00:00:00Z", ...fields });
    }
  };
  const groups = (): string[][] => useUi.getState().tabGroups.map((group) => [...group.keys]);
  const locators = (...at: number[]): string[] => at.map((index) => tabs[index]!.locator);

  it("are of one server", () => {
    seedHosts(dotcom(), ghe());
    open(0, 2);
    expect(groups()).toEqual([]);
    open(1);
    expect(groups()).toEqual([locators(0, 1)]);
    open(3);
    expect(groups()).toEqual([locators(0, 1), locators(2, 3)]);
  });

  it("stay apart once dismissed", () => {
    seedHosts(dotcom(), ghe());
    open(0, 1);
    deleteTabGroup(useUi.getState().tabGroups[0]!.id);
    upsertTabIdentity(tabs[0]!, {
      title: titles[0],
      asOf: "2026-09-21T00:00:00Z",
      updatedAt: "2026-09-21T00:00:00Z",
      ...fields,
    });
    expect(groups()).toEqual([]);
  });

  it("are the only server's whatever a tab says of its server", () => {
    seedHosts(dotcom());
    const { host: _host, ...unsaid } = tabs[1]!;
    open(0);
    openTab(unsaid);
    upsertTabIdentity(unsaid, { title: titles[1], asOf: "2026-09-20T00:00:00Z", ...fields });
    expect(groups()).toEqual([locators(0, 1)]);
  });
});

describe("a commit's events are its repository's, on its server", () => {
  const oid = "a".repeat(40);
  const scope = prReadScope(onGhe);
  const moves = repoMovesKey(scope, "octo/smoke", oid, "first");
  const symbols = repoSymbolsKey(scope, "octo/smoke", oid, "a.ts", "shown", "first");
  const stale = (key: readonly unknown[]): boolean | undefined =>
    queryClient.getQueryState(key)?.isInvalidated;

  beforeEach(() => {
    seedHosts(dotcom(), ghe());
    resetUi({
      booted: true,
      pr: null,
      activeCommit: { repoPath: "octo/smoke", oid, scope, tab: "c" },
    });
    queryClient.setQueryData(moves, {});
    queryClient.setQueryData(symbols, {});
  });
  const event = (host: string, scopeName: string) =>
    JSON.stringify({
      host,
      locator: null,
      repoPath: "octo/smoke",
      scope: scopeName,
      base: "b".repeat(40),
      head: oid,
      path: "a.ts",
    });

  it("a move index", async () => {
    expect(handleMoveIndexUpdated(event(DOTCOM, oid))).toBe(false);
    expect(handleMoveIndexUpdated(event(GHE, oid))).toBe(true);
    await waitFor(() => expect(stale(moves)).toBe(true));
  });

  it("a formatting run", async () => {
    expect(handleFormattingUpdated(event(DOTCOM, `commit:${oid}`))).toBe(false);
    expect(handleFormattingUpdated(event(GHE, `commit:${oid}`))).toBe(true);
    await waitFor(() => expect(stale(symbols)).toBe(true));
  });
});

describe("a PR's questions to AI are of its own server", () => {
  const PRS = [onDotcom, onGhe];
  const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  /** The PRs whose conversations were asked for, or in, with `method` since the last look. */
  const askedOf = (method: string): (string | undefined)[] => {
    const { calls } = vi.mocked(fetch).mock;
    return calls
      .splice(0)
      .filter(([, init]) => (init?.method ?? "GET") === method)
      .flatMap(([input]) => {
        const path = typeof input === "string" ? input : "";
        const pr = PRS.find((one) => path.startsWith(`${prApiPath(one)}/ai/conversations`));
        return path.includes("/ai/conversations") ? [pr?.locator] : [];
      });
  };

  beforeEach(() => {
    seedHosts(dotcom(), ghe());
    openedByPurr();
    fakeAiServer();
    resetUi({ booted: true, pr: onGhe, tabs: PRS });
    for (const pr of PRS) {
      seedSession(queryClient, pr, makeSession({ repo: "octo/smoke", snapshotId: "snap-1" }));
    }
  });
  afterEach(() => localStorage.clear());

  it("an answer on one has only its questions read again", async () => {
    const { result } = renderHook(() => PRS.map((pr) => useAiConversations("ask", pr, null)), {
      wrapper,
    });
    await waitFor(() => expect(result.current.every(({ isSuccess }) => isSuccess)).toBe(true));
    expect(askedOf("GET")).toEqual(PRS.map(({ locator }) => locator));
    for (const { locator } of PRS) {
      await settled(() => void handleAiChanged(JSON.stringify({ locator })));
      expect(askedOf("GET")).toEqual([locator]);
    }
  });

  it("what is typed on one is asked there, and stands in the other's box as it was", async () => {
    const { result } = renderHook(() => PRS.map((pr) => useAskDraft(pr, NEW_QUESTION).text), {
      wrapper,
    });
    const type = (pr: PrRefPayload, text: string) =>
      settled(() => {
        useUi.setState({ pr });
        editDraft(NEW_QUESTION, (draft) => ({ ...draft, text }));
      });
    await type(onDotcom, "Why here?");
    await type(onGhe, "Why there?");
    expect(result.current).toEqual(["Why here?", "Why there?"]);
    askedOf("POST");
    await act(() => askDraft(NEW_QUESTION));
    expect(askedOf("POST")).toEqual([onGhe.locator]);
    expect(result.current).toEqual(["Why here?", ""]);
  });
});

describe("Help offers what any server's provider has", () => {
  const without = { capabilities: capabilitiesWith() };
  it.each([
    ["the second", capabilitiesWith("batchedReview"), 1],
    ["neither", capabilitiesWith(), 0],
  ])("%s", (_name, capabilities, count) => {
    seedHosts(dotcom(without), ghe({ capabilities }));
    openExclusiveModal("help");
    show(<Help />);
    expect(screen.queryAllByText("open the review bar")).toHaveLength(count);
  });
});

it("someone's profile is read from the server they are named on, and kept as that server's", async () => {
  seedHosts(dotcom(), ghe());
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string) =>
      Promise.resolve(
        new Response(JSON.stringify({ login: "alice", name: path }), {
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
  );
  const Name = (): ReactNode => <p>{useUserProfile("alice").data?.name}</p>;
  show(
    [DOTCOM, GHE].map((host) => (
      <HostReadScope key={host} host={host}>
        <Name />
      </HostReadScope>
    )),
  );
  await waitFor(() =>
    expect([...document.querySelectorAll("p")].map((name) => name.textContent)).toEqual([
      `/api/hosts/${DOTCOM}/user/alice`,
      `/api/hosts/${GHE}/user/alice`,
    ]),
  );
});

it("a PR's files are highlighted ahead with several servers", async () => {
  seedHosts(dotcom(), ghe());
  void prefetchHighlights(onGhe, [{ blob: "1", rev: "r1", path: "a.ts" }]);
  await waitFor(() =>
    expect(vi.mocked(fetch).mock.calls.map(([path]) => path)).toEqual([
      `/api/pr/${encodeURIComponent(onGhe.locator)}/highlight/bulk`,
    ]),
  );
});

describe("the history of a PR's clone is asked of its own server", () => {
  const clone = (state: "shallow" | "deepening"): ClonePayload => ({
    repo: "octo/smoke",
    state,
    progress: null,
    error: null,
    failure: null,
    bytes: 1024,
    remoteBytes: null,
    finishing: state === "deepening",
    updatedAt: null,
  });
  /** Answers each clone path as `answers` has it; what was asked of any is added to the result. */
  const serveClones = (answers: Record<string, () => ClonePayload>): string[] => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) => {
        const answer = Object.entries(answers).find(([host]) =>
          path.startsWith(`/api/hosts/${host}/repos/octo/smoke/clone`),
        )?.[1];
        if (path.includes("clone")) asked.push(`${init?.method ?? "GET"} ${path}`);
        if (answer) return Promise.resolve(new Response(JSON.stringify(answer())));
        return new Promise<Response>(() => {});
      }),
    );
    return asked;
  };
  const open = (pr: PrRefPayload): void => {
    seedSession(
      queryClient,
      pr,
      makeSession({
        ref: pr,
        repo: "octo/smoke",
        clone: { managed: true, history: "shallow" },
      }),
    );
  };

  it.each([onDotcom, onGhe])("the header's chip reads, starts and stops: %o", async (pr) => {
    seedHosts(dotcom(), ghe());
    let state: "shallow" | "deepening" = "shallow";
    const asked = serveClones({ [pr.host!]: () => clone(state) });
    for (const each of [onDotcom, onGhe]) open(each);
    resetUi({ booted: true, pr, tabs: [onDotcom, onGhe] });
    show(<HistoryIndicator />);
    const at = `/api/hosts/${pr.host}/repos/octo/smoke/clone`;
    await waitFor(() => expect(asked).toContain(`GET ${at}`));
    state = "deepening";
    await settled(() => screen.getByRole("button").click());
    const stop = await screen.findByRole("button", { name: /Stop downloading/ });
    await settled(() => stop.click());
    expect(new Set(asked)).toEqual(
      new Set([`GET ${at}`, `POST ${at}/deepen`, `POST ${at}/cancel`]),
    );
  });

  it("two of one name are two answers", async () => {
    seedHosts(dotcom(), ghe());
    const asked = serveClones({
      [DOTCOM]: () => clone("shallow"),
      [GHE]: () => clone("deepening"),
    });
    const States = (): ReactNode =>
      [DOTCOM, GHE].map((host) => (
        <span key={host}>{useClone(host, "octo/smoke", true, false).data?.state ?? "…"} </span>
      ));
    const container = show(<States />);
    await waitFor(() => expect(container.textContent).toBe("shallow deepening "));
    expect(asked).toHaveLength(2);

    // A change of one server's account leaves the other's as it is.
    await settled(() => seedHosts(dotcom(), ghe({ revision: "another.1" })));
    const [dotcomKey, gheKey] = [DOTCOM, GHE].map((host) =>
      cloneKey(hostReadScope(host), "octo/smoke"),
    );
    expect(queryClient.getQueryData(dotcomKey!)).toEqual(clone("shallow"));
    expect(queryClient.getQueryData(gheKey!)).toEqual(clone("deepening"));
  });

  it("a shallow answer has only its own server's read again", async () => {
    seedHosts(dotcom(), ghe());
    const stale = (host: string): boolean | undefined =>
      queryClient.getQueryState(cloneKey(hostReadScope(host), "octo/smoke"))?.isInvalidated;
    for (const host of [DOTCOM, GHE])
      queryClient.setQueryData(cloneKey(hostReadScope(host), "octo/smoke"), clone("shallow"));
    resetUi({ booted: true, pr: onGhe, tabs: [onGhe] });
    const Shallow = (): null => {
      useArmClonePoll(true, 1);
      return null;
    };
    show(<Shallow />);
    await waitFor(() => expect(stale(GHE)).toBe(true));
    expect(stale(DOTCOM)).toBe(false);
  });

  it("a tab a link opened by its locator alone watches the clone its refusal names", async () => {
    seedHosts(dotcom(), ghe());
    const linked = { locator: onGhe.locator };
    resetUi({ booted: true, pr: linked, tabs: [linked] });
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        if (path.includes("/clone")) asked.push(path);
        else if (path.includes("/session")) {
          const refusal = { error: "busy", code: "clone_busy", repo: "octo/smoke", host: GHE };
          return Promise.resolve(new Response(JSON.stringify(refusal), { status: 503 }));
        }
        return new Promise<Response>(() => {});
      }),
    );
    const Blocked = (): null => {
      useCloneBusyRetry();
      return null;
    };
    show(<Blocked />);
    // The refused session is tried again a few times first.
    await waitFor(() => expect(asked).toEqual([`/api/hosts/${GHE}/repos/octo/smoke/clone`]), {
      timeout: 8_000,
    });
  }, 10_000);

  it("a refresh its download blocks waits for that download", async () => {
    seedHosts(dotcom(), ghe());
    open(onGhe);
    resetUi({ booted: true, pr: onGhe, tabs: [onGhe] });
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        if (path.endsWith("/refresh"))
          return Promise.resolve(
            new Response(JSON.stringify({ error: "finishing", code: "clone_busy" }), {
              status: 503,
            }),
          );
        if (!path.includes("/clone")) return new Promise<Response>(() => {});
        asked.push(path);
        return Promise.resolve(new Response(JSON.stringify(clone("shallow"))));
      }),
    );
    await act(() => refreshPr(onGhe));
    expect(asked).toEqual([`/api/hosts/${GHE}/repos/octo/smoke/clone`]);
  });
});
