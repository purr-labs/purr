// Boot restore: relaunching purr must land you exactly where you left off.
//
// The store's boot initialisers run ONCE, at module evaluation, off the
// ui-state cache that main.tsx has already filled — so every test here reloads
// the module graph (`vi.resetModules`) with a seeded store and a chosen URL
// hash, which is the only way to exercise that path faithfully. The three-way
// precedence being pinned down is:
//
//   #pr= deep link  >  `purr <pr>` (GET /api/boot)  >  the restored active tab
//
// and in all three cases the OTHER saved tabs stay open.

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BootPayload, PrRefPayload, UiStatePayload } from "@purr/api-types";

const prA: PrRefPayload = {
  locator: "L7",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
  needsAccount: true,
};
const prB: PrRefPayload = {
  locator: "L3",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 3,
  needsAccount: true,
};
const prC: PrRefPayload = {
  locator: "L9",
  repoPath: "octo/gadgets",
  repoName: "gadgets",
  repoOwner: "octo",
  number: 9,
  needsAccount: true,
};

/** A local change, as `purr <local change>` names it: served with no account. */
const localChange: PrRefPayload = {
  locator: "testlocal:local:sandbox#1",
  repoPath: "local/sandbox",
  repoName: "sandbox",
  repoOwner: "local",
  number: 1,
  needsAccount: false,
};

const key = (ref: PrRefPayload): string => ref.locator;

/** Undoes `bootApp`'s `prScoped`. */
let uninstallPrScope: (() => void) | null = null;

/**
 * Each `bootApp` case re-imports the whole module graph (`vi.resetModules`) AND
 * renders the app, which on a loaded machine legitimately exceeds vitest's 5s
 * default — it then fails as a timeout rather than on any assertion.
 */
const BOOT_APP_TIMEOUT_MS = 60_000;

/** Room for the real `BOOT_TIMEOUT_MS` abort to fire before `waitFor` gives up. */
const BOOT_SETTLE_TIMEOUT_MS = 15_000;

type Store = typeof import("./store.ts");

/**
 * Reloads the module graph with `served` as the ui-state store and `hash` as the
 * URL, then returns the freshly evaluated store — the state it comes back with
 * IS the state a relaunched purr would paint.
 */
const bootStore = async (served: Partial<UiStatePayload>, hash = ""): Promise<Store> => {
  location.hash = hash;
  // Let the `hashchange` that assignment may have queued fire BEFORE the fresh
  // App mounts and starts listening. Clearing a hash an earlier test left behind
  // otherwise delivers "the URL now names no PR" to the app under test, whose
  // `useHashRoute` dutifully calls `showLanding()` — and the restored tab is
  // deactivated for reasons that have nothing to do with the test.
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.resetModules();
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string) =>
      path === "/api/ui-state"
        ? Promise.resolve(new Response(JSON.stringify(served)))
        : Promise.reject(new Error(`unexpected fetch: ${path}`)),
    ),
  );
  const uiState = await import("./lib/uiState.ts");
  await uiState.loadUiState();
  return await import("./store.ts");
};

/**
 * Boots the store as above AND renders the app against it, with `initialPr`
 * standing in for whatever `purr <pr>` pre-opened (the `GET /api/boot` answer).
 */
const bootApp = async (
  served: Partial<UiStatePayload>,
  options: {
    hash?: string;
    initialPr?: PrRefPayload | null;
    /** Leave every PR's session/review UNSEEDED — for the tab-identity case,
     * where the whole point is what the strip can paint with no session at
     * all. */
    seedSessions?: boolean;
    /** The server's reading of the URL's `pr` when no saved tab is that PR. */
    linkedRef?: PrRefPayload;
    /** Answer `linkedRef` from `POST /api/prs/resolve` after mount, not from the cache. */
    linkedOverWire?: boolean;
    /** The cached boot answer says the account is signed in. */
    signedIn?: boolean;
    /** The first reading of the link is discarded (the account settled while it was asked). */
    discardFirstReading?: boolean;
    /** The server finds no PR the link names (with `linkedOverWire`). */
    linkRefused?: boolean;
    /** Render under React's StrictMode, which mounts every effect twice. */
    strict?: boolean;
    /** Answers a request itself, or leaves it to the stubs above (undefined). */
    onFetch?: (path: string) => Promise<Response> | undefined;
    /** Scope every PR request to its acting answer, as the app does outside tests. */
    prScoped?: boolean;
  } = {},
): Promise<Store> => {
  const store = await bootStore(served, options.hash);
  const { App } = await import("./App.tsx");
  if (options.prScoped) {
    const { installPrScope } = await import("./queries/acting.ts");
    uninstallPrScope = installPrScope();
  }
  const { emptyReview, makeSession } = await import("./test/fixtures.tsx");
  const { bootKey, recentPrsKey, reviewKey, sessionKey } = await import("./queries.ts");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(bootKey(), {
    initialPr: options.initialPr ?? null,
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
    localChanges: [],
    ...(options.signedIn ? { state: "signed-in" as const } : {}),
  } satisfies BootPayload);
  client.setQueryData(recentPrsKey(), { prs: [] });
  if (options.linkedRef && options.linkedOverWire) {
    const answer = JSON.stringify(
      options.linkRefused
        ? { ref: null, refusal: "unresolved", reason: "no such PR" }
        : { ref: options.linkedRef },
    );
    const { setAccountRevision } = await import("./api.ts");
    let readings = 0;
    const passThrough = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) => {
        if (path !== "/api/prs/resolve") return passThrough(path, init);
        readings++;
        // The account settles while the first reading is asked: its answer, stamped with the
        // settled account, was asked under none, so the client discards it.
        if (options.discardFirstReading && readings === 1) {
          return setAccountRevision("rev-settled").then(
            () => new Response(answer, { headers: { "x-purr-account": "rev-settled" } }),
          );
        }
        return new Promise<Response>((resolve) =>
          setTimeout(() => resolve(new Response(answer)), 50),
        );
      }),
    );
  } else if (options.linkedRef && options.hash) {
    const { resolvePrKey } = await import("./queries/keys.ts");
    const { hashPrText } = await import("./queries/resolve.ts");
    const { queryClient } = await import("./queryClient.ts");
    const linked = new URLSearchParams(options.hash.slice(1)).get("pr") ?? "";
    // The app's own client: the link is read through it (`resolvePr`).
    queryClient.setQueryData(resolvePrKey("locator", hashPrText(linked)), {
      ref: options.linkedRef,
    });
  }
  if (options.onFetch) {
    const { onFetch } = options;
    const passThrough = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) => onFetch(path) ?? passThrough(path, init)),
    );
  }
  if (options.seedSessions !== false) {
    for (const ref of [prA, prB, prC]) {
      client.setQueryData(sessionKey(ref), makeSession({ repo: ref.repoPath, ref }));
      client.setQueryData(reviewKey(ref), emptyReview);
    }
  }
  const app = (
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>
  );
  render(options.strict ? <StrictMode>{app}</StrictMode> : app);
  return store;
};

/** A saved session: two tabs open, the second one active, sitting on a file. */
const savedTwoTabs: UiStatePayload = {
  global: {},
  session: { tabs: [prA, prB], activeTab: key(prB) },
  prs: {
    [key(prA)]: { scope: "c1oid", path: "src/widget.ts", dir: null },
    [key(prB)]: { scope: "head", path: "README.md", dir: null, hideReviewed: true },
  },
};

beforeEach(() => {
  location.hash = "";
});

afterEach(() => {
  cleanup();
  uninstallPrScope?.();
  uninstallPrScope = null;
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("restoring the saved session", () => {
  it("brings back the tab strip, in order, with the saved tab active", async () => {
    const { useUi } = await bootStore(savedTwoTabs);
    expect(useUi.getState().tabs).toEqual([prA, prB]);
    expect(useUi.getState().pr).toEqual(prB);
  });

  it("lands the active tab on its saved scope, file and per-tab prefs", async () => {
    const { useUi } = await bootStore(savedTwoTabs);
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBe("README.md");
    expect(useUi.getState().hideReviewed).toBe(true);
  });

  it("restores the saved split layout, including which panel had focus", async () => {
    const { useUi } = await bootStore({
      global: {},
      session: { tabs: [prA], activeTab: key(prA) },
      prs: {
        [key(prA)]: {
          layout: {
            dock: null,
            panels: [
              { id: "panel-1", path: "src/widget.ts", dir: null },
              { id: "panel-2", path: "README.md", dir: null },
            ],
            active: "panel-2",
          },
        },
      },
    });
    const { panels, path } = useUi.getState();
    expect(panels.panels.map((panel) => panel.path)).toEqual(["src/widget.ts", "README.md"]);
    expect(panels.active).toBe("panel-2");
    // The focused panel's file is what the rest of the app tracks.
    expect(path).toBe("README.md");
  });

  it("restores the folder view a tab was left in", async () => {
    const { useUi } = await bootStore({
      global: {},
      session: { tabs: [prA], activeTab: key(prA) },
      prs: { [key(prA)]: { path: "src/widget.ts", dir: "src" } },
    });
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("restores the tab strip with NO active tab when the session ended on the landing", async () => {
    const { useUi } = await bootStore({
      global: {},
      session: { tabs: [prA, prB], activeTab: null },
      prs: {},
    });
    expect(useUi.getState().tabs).toEqual([prA, prB]);
    expect(useUi.getState().pr).toBeNull();
  });

  it("drops a saved active tab that is no longer in the saved strip", async () => {
    const { useUi } = await bootStore({
      global: {},
      session: { tabs: [prA], activeTab: key(prB) },
      prs: {},
    });
    expect(useUi.getState().tabs).toEqual([prA]);
    expect(useUi.getState().pr).toBeNull();
  });

  it("starts clean when nothing is saved", async () => {
    const { useUi, restoredActiveTab } = await bootStore({ global: {}, prs: {}, session: {} });
    expect(useUi.getState().tabs).toEqual([]);
    expect(useUi.getState().pr).toBeNull();
    expect(restoredActiveTab).toBe(false);
  });

  it("takes the strip from THIS instance's session, not the shared global bucket", async () => {
    // Two purr instances used to share `global.tabs` and overwrite each other on
    // every tab change. The server hands each one its own `session` bucket; a
    // strip left in `global` by an older purr is migrated there server-side, so
    // the client only ever reads `session`.
    const { useUi } = await bootStore({
      global: { tabs: [prC], activeTab: key(prC) },
      prs: {},
      session: { tabs: [prA, prB], activeTab: key(prA) },
    });
    expect(useUi.getState().tabs).toEqual([prA, prB]);
    expect(useUi.getState().pr).toEqual(prA);
  });

  /* ------------------------------------------ tab identity (design §4.3/§5) */

  it("restores every tab's identity snapshot synchronously, with no request of any kind", async () => {
    // `bootStore`'s stubbed fetch REJECTS anything but `/api/ui-state`, so a
    // single request here — an identity call, a session build — would throw.
    const { useUi } = await bootStore({
      global: {},
      prs: {},
      session: {
        tabs: [prA, prB],
        activeTab: key(prB),
        tabIdentities: {
          [key(prA)]: {
            title: "Add widgets to the settings modal",
            author: "alice",
            state: "OPEN",
            isDraft: false,
            headRefName: "feat/widgets",
            baseRefName: "main",
            asOf: "2026-09-02T11:00:00Z",
          },
          [key(prB)]: { title: "Rework the gadget rail", asOf: "2026-09-02T10:00:00Z" },
        },
      },
    });
    expect(useUi.getState().identities).toEqual({
      [key(prA)]: {
        title: "Add widgets to the settings modal",
        author: "alice",
        state: "OPEN",
        isDraft: false,
        headRefName: "feat/widgets",
        baseRefName: "main",
        asOf: "2026-09-02T11:00:00Z",
      },
      [key(prB)]: { title: "Rework the gadget rail", asOf: "2026-09-02T10:00:00Z" },
    });
  });

  it(
    "paints every restored tab's title on the FIRST render, before any session query resolves",
    async () => {
      // `bootStore`'s stubbed fetch rejects everything but `/api/ui-state`, and
      // no session is seeded for either tab — so a title on screen here can
      // only have come from the restored snapshot, synchronously.
      const { useUi } = await bootApp(
        {
          global: {},
          prs: {},
          session: {
            tabs: [prA, prB],
            activeTab: key(prB),
            tabIdentities: {
              [key(prA)]: {
                title: "Add widgets to the settings modal",
                asOf: "2026-09-02T11:00:00Z",
              },
              [key(prB)]: { title: "Rework the gadget rail", asOf: "2026-09-02T10:00:00Z" },
            },
          },
        },
        { initialPr: null, seedSessions: false },
      );
      expect(useUi.getState().identities[key(prA)]?.title).toBe(
        "Add widgets to the settings modal",
      );
      expect(useUi.getState().identities[key(prB)]?.title).toBe("Rework the gadget rail");
      expect(useUi.getState().tabs).toEqual([prA, prB]);
      fireEvent.keyDown(document.body, { key: "t" });
      const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
      expect(popup.textContent).toContain("Add widgets to the settings modal");
      expect(popup.textContent).toContain("Rework the gadget rail");
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it("an old ui-state file with no snapshots restores its tabs at tier 0, never throwing", async () => {
    const { useUi } = await bootStore(savedTwoTabs);
    expect(useUi.getState().tabs).toEqual([prA, prB]);
    expect(useUi.getState().identities).toEqual({});
  });

  it("drops a snapshot for a PR that is not one of the restored tabs", async () => {
    const { useUi } = await bootStore({
      global: {},
      prs: {},
      session: {
        tabs: [prA],
        activeTab: key(prA),
        tabIdentities: {
          [key(prA)]: { title: "Add widgets", asOf: "2026-09-02T11:00:00Z" },
          [key(prC)]: { title: "Not open here", asOf: "2026-09-02T11:00:00Z" },
        },
      },
    });
    expect(Object.keys(useUi.getState().identities)).toEqual([key(prA)]);
  });

  it("restores global display prefs alongside the session", async () => {
    const { useUi } = await bootStore({
      global: {
        view: "split",
        wrap: false,
        treeView: true,
        searchCtx: 9,
        searchToggles: { matchCase: true, wholeWord: false, regex: true },
      },
      prs: {},
      session: {},
    });
    const state = useUi.getState();
    expect(state.view).toBe("split");
    expect(state.wrap).toBe(false);
    expect(state.treeView).toBe(true);
    expect(state.searchCtx).toBe(9);
    expect(state.searchToggles).toEqual({ matchCase: true, wholeWord: false, regex: true });
  });
});

describe("what wins the active tab", () => {
  it("a legacy #pr= link to no saved tab waits for the server's reading, restoring no active tab", async () => {
    const { useUi, restoredActiveTab, unresolvedLinkedPr } = await bootStore(
      savedTwoTabs,
      "#pr=octo%2Fgadgets%2F9",
    );
    expect(unresolvedLinkedPr).toBe("octo/gadgets/9");
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().tabs).toEqual([prA, prB]);
    // A deep link is the user's own destination: it settles the route outright,
    // so `purr <pr>`'s pre-opened PR is never consulted (see usePrRoute).
    expect(restoredActiveTab).toBe(false);
  });

  it(
    "a #pr= deep link wins once read, and the saved tabs stay open beside it",
    async () => {
      const { useUi } = await bootApp(savedTwoTabs, { hash: "#pr=L9", linkedRef: prC });
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      expect(useUi.getState().tabs).toEqual([prA, prB, prC]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it("a deep link to an ALREADY-saved tab activates it without duplicating the tab", async () => {
    const { useUi } = await bootStore(savedTwoTabs, "#pr=L7");
    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().tabs).toEqual([prA, prB]);
    // ...and it still lands on that tab's saved place.
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("a deep link's own commit= scope outranks the tab's saved scope", async () => {
    const { useUi } = await bootStore(savedTwoTabs, "#pr=L7&commit=head");
    expect(useUi.getState().scope).toBe("head");
  });

  it("marks a restored active tab as restored, so the CLI still gets its say", async () => {
    const { restoredActiveTab } = await bootStore(savedTwoTabs);
    expect(restoredActiveTab).toBe(true);
  });

  it(
    "`purr <pr>` wins over the restored active tab, keeping every saved tab open",
    async () => {
      const { useUi } = await bootApp(savedTwoTabs, { initialPr: prC });
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      expect(useUi.getState().tabs).toEqual([prA, prB, prC]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "with no `purr <pr>` argument, the restored tab stays active",
    async () => {
      const { useUi } = await bootApp(savedTwoTabs, { initialPr: null });
      // The HEADER's title — every restored tab's LABEL carries the same text
      // now (tab-identity design §6), so text alone no longer names one node.
      await waitFor(() =>
        expect(screen.getByText("Add widgets", { selector: "[data-pr-title-text]" })).toBeDefined(),
      );
      expect(useUi.getState().pr).toEqual(prB);
      expect(useUi.getState().tabs).toEqual([prA, prB]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "`purr <pr>` naming an ALREADY-saved tab just activates it",
    async () => {
      const { useUi } = await bootApp(savedTwoTabs, { initialPr: prA });
      await waitFor(() => expect(useUi.getState().pr).toEqual(prA));
      expect(useUi.getState().tabs).toEqual([prA, prB]);
      expect(useUi.getState().path).toBe("src/widget.ts");
    },
    BOOT_APP_TIMEOUT_MS,
  );

  /**
   * `purr <pr>` naming the tab that is ALREADY the restored active one changes nothing in the
   * store when it is applied. When `/api/boot` is the last answer to arrive (a cold server), no
   * later render came to read that it had been applied, and the tab sat on "Opening…" with its
   * session never asked for.
   */
  it(
    "`purr <pr>` naming the restored active tab settles the route even when boot answers last",
    async () => {
      const requested: string[] = [];
      const store = await bootStore(savedTwoTabs);
      expect(store.restoredActiveTab).toBe(true);
      const { App } = await import("./App.tsx");
      const { emptyReview, makeAuth, makeSession } = await import("./test/fixtures.tsx");
      const { recentPrsKey, reviewKey } = await import("./queries.ts");
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(recentPrsKey(), { prs: [] });
      for (const ref of [prA, prB, prC]) client.setQueryData(reviewKey(ref), emptyReview);
      let answerBoot: () => void = () => undefined;
      const bootAnswered = new Promise<void>((resolve) => {
        answerBoot = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string) => {
          requested.push(path);
          if (path === "/api/boot") {
            return bootAnswered.then(
              () =>
                new Response(
                  JSON.stringify({
                    initialPr: prB,
                    currentRepo: null,
                    viewer: null,
                    historyPolicy: "eager",
                    localChanges: [],
                    state: "signed-in",
                  } satisfies BootPayload),
                ),
            );
          }
          if (path === "/api/auth")
            return Promise.resolve(new Response(JSON.stringify(makeAuth())));
          if (path.includes("/session")) {
            return Promise.resolve(
              new Response(JSON.stringify(makeSession({ repo: prB.repoPath, ref: prB }))),
            );
          }
          return Promise.resolve(new Response("{}", { status: 404 }));
        }),
      );
      render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>,
      );
      await waitFor(() => expect(requested).toContain("/api/boot"));
      // Everything else answers first: boot is the last word.
      await waitFor(() => expect(client.isFetching()).toBe(1));
      answerBoot();

      await waitFor(() => expect(store.useUi.getState().routeSettled).toBe(true));
      await waitFor(() =>
        expect(requested.some((path) => path.includes("/api/pr/L3/session"))).toBe(true),
      );
      expect(store.useUi.getState().pr).toEqual(prB);
      expect(store.useUi.getState().tabs).toEqual([prA, prB]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  /**
   * `purr <pr>` with no tab to restore: the splash holds until the CLI's PR is open. Settling
   * the route on the boot answer's own render would mount the landing first, for one commit,
   * and its browser asks for its lists before the PR replaces it.
   */
  // Signed out too: a local change (`purr <local change>`) needs no account, and the signed-out
  // boot answer must hold the splash for it just the same.
  // A restored GitHub tab is no destination until the boot answer lands: signed out, it must not
  // ask for a sign-in the change `purr` was launched with may not need.
  it.each([
    { state: "signed-in", restored: "nothing", tabs: [], opened: prC },
    { state: "signed-out", restored: "nothing", tabs: [], opened: localChange },
    { state: "signed-out", restored: "a GitHub tab", tabs: [prA], opened: localChange },
  ] as const)(
    "`purr <pr>` with $restored restored opens its PR with no other screen first ($state)",
    async ({ state, tabs, opened }) => {
      const requested: string[] = [];
      const store = await bootStore({
        global: {},
        session: { tabs: [...tabs], activeTab: tabs[0]?.locator ?? null },
      });
      expect(store.restoredActiveTab).toBe(tabs.length > 0);
      const { App } = await import("./App.tsx");
      const { emptyReview, makeAuth, makeSession } = await import("./test/fixtures.tsx");
      const { authKey, reviewKey } = await import("./queries.ts");
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(reviewKey(opened), emptyReview);
      let answerBoot = (): void => {};
      const bootAnswered = new Promise<void>((resolve) => {
        answerBoot = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string) => {
          requested.push(path);
          if (path === "/api/boot") {
            return bootAnswered.then(
              () =>
                new Response(
                  JSON.stringify({
                    initialPr: opened,
                    currentRepo: null,
                    viewer: null,
                    historyPolicy: "eager",
                    localChanges: [],
                    state,
                  } satisfies BootPayload),
                ),
            );
          }
          if (path === "/api/auth")
            return Promise.resolve(
              new Response(
                JSON.stringify(
                  state === "signed-in"
                    ? makeAuth()
                    : makeAuth({ state: "signed-out", anyCanAct: undefined }),
                ),
              ),
            );
          if (path.includes("/session")) {
            return Promise.resolve(
              new Response(JSON.stringify(makeSession({ repo: opened.repoPath, ref: opened }))),
            );
          }
          return Promise.resolve(new Response("{}", { status: 404 }));
        }),
      );
      // Every screen mounted for no PR, however briefly: the landing, or the sign-in screen.
      const noPrScreens: string[] = [];
      // Read from the records' added nodes: a screen mounted and replaced within one task is
      // gone from the document before the observer's callback runs.
      const watcher = new MutationObserver((records) => {
        for (const added of records.flatMap((record) => [...record.addedNodes])) {
          if (!(added instanceof Element)) continue;
          for (const [name, selector] of [
            ["landing", "[data-landing-scroll]"],
            ["sign-in", "[data-signin]"],
          ] as const) {
            if (added.matches(selector) || added.querySelector(selector)) noPrScreens.push(name);
          }
        }
      });
      watcher.observe(document.body, { childList: true, subtree: true });
      render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>,
      );

      // The account is known before the boot answer is, the order that leaves most room for a
      // wrong screen.
      await waitFor(() => expect(client.getQueryData(authKey())).toBeDefined());
      await new Promise((resolve) => setTimeout(resolve, 0));
      answerBoot();
      await waitFor(() =>
        expect(
          requested.some((path) =>
            path.includes(`/api/pr/${encodeURIComponent(opened.locator)}/session`),
          ),
        ).toBe(true),
      );
      expect(store.useUi.getState().pr).toEqual(opened);
      // The landing's own reads: its PR lists.
      const landing = /^\/api\/prs\/(?:recent|browse)\b/;
      expect(requested.filter((path) => landing.test(path))).toEqual([]);
      watcher.disconnect();
      expect(noPrScreens).toEqual([]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it.each([
    { known: "in full", tab: prA },
    { known: "by its locator alone", tab: { locator: prA.locator } },
  ])(
    "signed out, a restored GitHub tab known $known asks for a sign-in once the boot names no other change",
    async ({ tab }) => {
      const { makeAuth } = await import("./test/fixtures.tsx");
      let answerBoot = (): void => {};
      const bootAnswered = new Promise<void>((resolve) => {
        answerBoot = resolve;
      });
      const store = await bootStore({
        global: {},
        session: { tabs: [tab], activeTab: prA.locator },
      });
      const { App } = await import("./App.tsx");
      const { installPrScope } = await import("./queries/acting.ts");
      uninstallPrScope = installPrScope();
      const { authKey } = await import("./queries.ts");
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string) => {
          if (path === "/api/boot") {
            return bootAnswered.then(
              () =>
                new Response(
                  JSON.stringify({
                    initialPr: null,
                    currentRepo: null,
                    viewer: null,
                    historyPolicy: "eager",
                    localChanges: [],
                    state: "signed-out",
                  } satisfies BootPayload),
                ),
            );
          }
          if (path === "/api/auth")
            return Promise.resolve(
              new Response(JSON.stringify(makeAuth({ state: "signed-out", anyCanAct: undefined }))),
            );
          if (path === "/api/prs/resolve")
            return Promise.resolve(new Response(JSON.stringify({ ref: prA })));
          if (path.includes("/session"))
            return Promise.resolve(
              new Response(JSON.stringify({ error: "signed out", code: "signed-out" }), {
                status: 401,
              }),
            );
          return Promise.resolve(new Response("{}", { status: 404 }));
        }),
      );
      render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>,
      );
      await waitFor(() => expect(client.getQueryData(authKey())).toBeDefined());
      // Everything but the boot has answered, the tab's own description included.
      await waitFor(() => expect(store.useUi.getState().pr?.needsAccount).toBe(true));
      expect(document.querySelector("[data-signin]")).toBeNull();
      answerBoot();
      await waitFor(() => expect(document.querySelector("[data-signin]")).not.toBeNull());
      expect(store.useUi.getState().pr?.locator).toBe(prA.locator);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  /**
   * A boot that fails, or accepts the connection and then never answers, must not
   * wedge the app. `usePrRoute` waits for `boot.isError || boot.data`, so before
   * `BOOT_TIMEOUT_MS` a stalled boot left `routeSettled` false and the restored tab
   * on "Opening…" forever — no error, no Try again, nothing to click.
   */
  it.each([
    // A stall that honours the abort signal, exactly as `fetch` does — the
    // request only ends because the time-box aborts it.
    [
      "hangs",
      (signal?: AbortSignal | null) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    ],
    ["500s", () => Promise.resolve(new Response("{}", { status: 500 }))],
  ])(
    "settles the route on its saved tabs when /api/boot %s",
    async (_label, bootAnswer) => {
      const store = await bootStore(savedTwoTabs);
      expect(store.useUi.getState().routeSettled).toBe(false);

      const { App } = await import("./App.tsx");
      const { emptyReview, makeAuth, makeSession } = await import("./test/fixtures.tsx");
      const { recentPrsKey, reviewKey } = await import("./queries.ts");
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(recentPrsKey(), { prs: [] });
      for (const ref of [prA, prB, prC]) client.setQueryData(reviewKey(ref), emptyReview);
      // `/api/auth` gets a real auth payload: the identity banner reads its
      // `identities` list, which a session body does not have.
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string, options?: RequestInit) =>
          path === "/api/boot"
            ? bootAnswer(options?.signal)
            : Promise.resolve(
                new Response(JSON.stringify(path === "/api/auth" ? makeAuth() : makeSession())),
              ),
        ),
      );
      render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>,
      );

      // The route settles on the restored tab rather than waiting forever, and the
      // PR actually opens.
      await waitFor(() => expect(store.useUi.getState().routeSettled).toBe(true), {
        timeout: BOOT_SETTLE_TIMEOUT_MS,
      });
      expect(store.useUi.getState().pr).toEqual(prB);
      expect(store.useUi.getState().tabs).toEqual([prA, prB]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "passes an abort signal to /api/boot, so a stall cannot outlast the time-box",
    async () => {
      const { BOOT_TIMEOUT_MS } = await import("./queries.ts");
      expect(BOOT_TIMEOUT_MS).toBeGreaterThan(0);
      const signals: (AbortSignal | null | undefined)[] = [];
      await bootStore(savedTwoTabs);
      const { App } = await import("./App.tsx");
      const { emptyReview } = await import("./test/fixtures.tsx");
      const { recentPrsKey, reviewKey } = await import("./queries.ts");
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(recentPrsKey(), { prs: [] });
      for (const ref of [prA, prB, prC]) client.setQueryData(reviewKey(ref), emptyReview);
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string, options?: RequestInit) => {
          if (path === "/api/boot") signals.push(options?.signal);
          return Promise.resolve(new Response(JSON.stringify({ initialPr: null })));
        }),
      );
      render(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>,
      );
      await waitFor(() => expect(signals.length).toBeGreaterThan(0));
      expect(signals[0]).toBeInstanceOf(AbortSignal);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  /**
   * The restored tab is PROVISIONAL until `GET /api/boot` says whether the CLI
   * named a different PR. Requesting its session first is not merely wasted work:
   * every PR-scoped route builds a session, and a cold build shells out to git
   * synchronously — so purr would block its own event loop cloning a repository
   * it is about to abandon.
   */
  it("requests no PR-scoped data for a restored tab until /api/boot has answered", async () => {
    const requested: string[] = [];
    const store = await bootStore(savedTwoTabs);
    expect(store.restoredActiveTab).toBe(true);
    expect(store.useUi.getState().routeSettled).toBe(false);

    const { App } = await import("./App.tsx");
    const { makeAuth, makeSession } = await import("./test/fixtures.tsx");
    const { recentPrsKey, reviewKey } = await import("./queries.ts");
    const { emptyReview } = await import("./test/fixtures.tsx");

    // The boot query is answered manually, so the gap between "restored" and
    // "boot answered" can be observed instead of raced.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(recentPrsKey(), { prs: [] });
    for (const ref of [prA, prB, prC]) client.setQueryData(reviewKey(ref), emptyReview);
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        requested.push(path);
        if (path === "/api/boot") {
          return Promise.resolve(
            new Response(JSON.stringify({ initialPr: prC, currentRepo: null })),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify(path === "/api/auth" ? makeAuth() : makeSession())),
        );
      }),
    );
    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );

    // Before anything settles, /api/boot is the ONLY thing asked for — no
    // session for the restored tab prB.
    expect(requested.filter((path) => path.includes("/api/pr/"))).toEqual([]);

    // Once the CLI's PR wins, its session (and only its) is fetched.
    await waitFor(() => expect(store.useUi.getState().pr).toEqual(prC));
    await waitFor(() =>
      expect(requested.some((path) => path.includes("/api/pr/L9/session"))).toBe(true),
    );
    expect(
      requested.some((path) => path.includes("/api/pr/L3/session")),
      "the provisional tab's session must never have been requested",
    ).toBe(false);
  });
});

// The navigation model's own durable state: a relaunch must bring back the
// Conversation pane as it was left AND the per-scope location memory, or
// "returning to a commit lands on the file you were reading" only holds until
// the next `purr` invocation (which, on a new random port, is a new origin —
// see lib/uiState.ts).
describe("restoring the navigation model's state", () => {
  it("brings the Conversation pane back open for the PR that had it open", async () => {
    const { useUi } = await bootStore({
      session: { tabs: [prA], activeTab: key(prA) },
      prs: { [key(prA)]: { conversationOpen: true } },
    });
    expect(useUi.getState().conversationOpen).toBe(true);
  });

  it("brings it back CLOSED for a PR that closed it, whatever the global default", async () => {
    const { useUi } = await bootStore({
      global: { conversationDefault: true },
      session: { tabs: [prA], activeTab: key(prA) },
      prs: { [key(prA)]: { conversationOpen: false } },
    });
    expect(useUi.getState().conversationOpen).toBe(false);
  });

  it("falls back to the global default for a PR with no saved pane state", async () => {
    const { useUi } = await bootStore({
      global: { conversationDefault: false },
      session: { tabs: [prA], activeTab: key(prA) },
      prs: { [key(prA)]: { scope: "head" } },
    });
    expect(useUi.getState().conversationOpen).toBe(false);
  });

  it("restores the per-scope location memory, pruned to the restored layout", async () => {
    const { useUi } = await bootStore({
      session: { tabs: [prA], activeTab: key(prA) },
      prs: {
        [key(prA)]: {
          layout: {
            dock: null,
            panels: [{ id: "panel-1", path: "src/widget.ts", dir: null }],
            active: "panel-1",
          },
          locations: {
            c1oid: { active: "panel-1", panels: { "panel-1": { path: "src/four.ts", dir: null } } },
            // Recorded when a second panel was open; that panel is gone.
            head: { active: "panel-9", panels: { "panel-9": { path: "README.md", dir: null } } },
          },
        },
      },
    });
    const { locations } = useUi.getState();
    expect(Object.keys(locations)).toEqual(["c1oid"]);
    expect(locations.c1oid!.panels["panel-1"]).toEqual({ path: "src/four.ts", dir: null });
  });

  /**
   * An inbox/search jump widens the rendered context to the full file so its
   * target line exists to scroll to. That used to be written to `context`, which
   * IS persisted — so one jump left `ui-state.json` holding `context: 100000` and
   * every later relaunch opened at "Context: full file". The widening is now an
   * override that no one persists.
   */
  it("never persists a jump's context widening as the durable pref", async () => {
    const store = await bootStore({
      session: { tabs: [prA], activeTab: key(prA) },
      prs: { [key(prA)]: { scope: "head", context: 5 } },
    });
    expect(store.useUi.getState().context).toBe(5);

    const { jumpToThread } = await import("./actions.ts");
    const { makeThread } = await import("./test/fixtures.tsx");
    const { effectiveContext } = store;
    store.useUi.setState({ booted: true, path: "src/widget.ts" });
    jumpToThread(makeThread({ id: "T_x", path: "src/widget.ts", line: 5, originalLine: 5 }));

    // Widened on screen...
    expect(effectiveContext(store.useUi.getState())).toBeGreaterThan(5);
    // ...but the pref, which is the only thing written, is untouched.
    expect(store.useUi.getState().context).toBe(5);

    const uiState = await import("./lib/uiState.ts");
    expect(uiState.readPr(key(prA)).context).toBe(5);
  });

  /**
   * The finder chip is a working-set choice that OUTRANKS the boot repo, so
   * sharing it let the window open on repo A decide where the window open on repo
   * B started. It belongs in the per-instance session bucket, beside the tab strip.
   */
  it("takes the finder chip from the per-instance session, not the shared bucket", async () => {
    await bootStore({
      // What another instance chose, and what THIS one did.
      global: { finderScope: { inline: "repo:someone/elses" } },
      session: { finderScope: { inline: "repo:octo/mine" } },
      prs: {},
    });
    const { loadRememberedScope } = await import("./lib/finderScope.ts");
    expect(loadRememberedScope("inline")).toEqual({ kind: "repo", owner: "octo", repo: "mine" });
  });

  it("remembers a finder chip into the session bucket, leaving `global` alone", async () => {
    await bootStore({ global: {}, session: {}, prs: {} });
    const { rememberScope } = await import("./lib/finderScope.ts");
    const uiState = await import("./lib/uiState.ts");
    rememberScope("inline", { kind: "repo", owner: "octo", repo: "mine" });
    expect(uiState.readSession().finderScope).toEqual({ inline: "repo:octo/mine" });
    // Nothing lands in the bucket every other instance reads.
    expect(uiState.readGlobal()).not.toHaveProperty("finderScope");
  });

  it("restores the pane's width as a global pref", async () => {
    await bootStore({ global: { conversationWidth: 512 }, prs: {} });
    const uiState = await import("./lib/uiState.ts");
    expect(uiState.readGlobal().conversationWidth).toBe(512);
  });

  it("restores and persists global markdown, svg, and image diff modes across relaunches", async () => {
    const store = await bootStore({
      global: {
        markdownDiffMode: "raw",
        svgDiffMode: "raw",
        imageDiffMode: "swipe",
        imageZoom: "2x",
      },
      prs: {},
    });
    expect(store.useUi.getState()).toMatchObject({
      markdownDiffMode: "raw",
      svgDiffMode: "raw",
      imageDiffMode: "swipe",
      imageZoom: "2x",
    });

    store.setMarkdownMode("rendered");
    store.setSvgMode("rendered");
    store.setImageDiffMode("onion-skin");
    store.setImageZoom("4x");

    const uiState = await import("./lib/uiState.ts");
    expect(uiState.readGlobal()).toMatchObject({
      markdownDiffMode: "rendered",
      svgDiffMode: "rendered",
      imageDiffMode: "onion-skin",
      imageZoom: "4x",
    });
  });
});

// Restored scope memory can only be pruned by panel id at restore time (no
// session has loaded yet), so the first real commit list it meets has to finish
// the job — otherwise a scope force-pushed away between two launches is kept
// forever, and the map is persisted behind a size cap.
describe("boot restore prunes scope memory against the loaded session", () => {
  it("drops entries for scopes the session no longer has, keeping the rest", async () => {
    const { useUi } = await bootApp(
      {
        global: { tabs: [prA], activeTab: key(prA) },
        prs: {
          [key(prA)]: {
            layout: {
              dock: null,
              panels: [{ id: "panel-1", path: "src/widget.ts", dir: null }],
              active: "panel-1",
            },
            locations: {
              // `makeSession`'s own commit.
              c1oid: {
                active: "panel-1",
                panels: { "panel-1": { path: "src/widget.ts", dir: null } },
              },
              // Force-pushed away since this was recorded.
              deadoid: {
                active: "panel-1",
                panels: { "panel-1": { path: "README.md", dir: null } },
              },
            },
          },
        },
      },
      { initialPr: prA },
    );
    await waitFor(() => expect(useUi.getState().booted).toBe(true));
    expect(Object.keys(useUi.getState().locations)).toEqual(["c1oid"]);
  });
});

// A legacy `commit=overview` link (from when the Conversation was a scope) has
// to beat the SAVED scope, not fall through to it: the link says "open this PR's
// conversation", and the head scope is what that means now.
describe("a legacy conversation-scope link at boot", () => {
  const savedOnACommit = {
    session: { tabs: [prA], activeTab: key(prA) },
    prs: { [key(prA)]: { scope: "c1oid", path: "src/widget.ts", dir: null } },
  };

  it("outranks the saved scope, landing on head", async () => {
    const { useUi } = await bootStore(savedOnACommit, "#pr=L7&commit=overview");
    expect(useUi.getState().scope).toBe("head");
  });

  it("still lets an ordinary link's own commit= win", async () => {
    const { useUi } = await bootStore(savedOnACommit, "#pr=L7&commit=c2oid");
    expect(useUi.getState().scope).toBe("c2oid");
  });

  it("leaves the saved scope alone when the link names no scope at all", async () => {
    const { useUi } = await bootStore(savedOnACommit, "#pr=L7");
    expect(useUi.getState().scope).toBe("c1oid");
  });

  it(
    "a legacy owner/repo/N link the server reads still lands on head with the pane open",
    async () => {
      // The tab was left on a commit with its pane closed: the link outranks both.
      const saved = {
        session: { tabs: [prA], activeTab: null },
        prs: { [key(prA)]: { scope: "c1oid", path: "src/widget.ts", conversationOpen: false } },
      };
      const { useUi } = await bootApp(saved, {
        hash: "#pr=octo%2Fpurr%2F7&commit=overview",
        initialPr: null,
        linkedRef: prA,
        // The server's reading arrives after the app has mounted, as it does over the wire.
        linkedOverWire: true,
      });
      await waitFor(() => expect(useUi.getState().pr).toEqual(prA));
      expect(useUi.getState().scope).toBe("head");
      await waitFor(() => expect(useUi.getState().conversationOpen).toBe(true));
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "a link left for the landing before the server answers does not open when it does",
    async () => {
      const { useUi } = await bootApp(
        { session: { tabs: [], activeTab: null } },
        { hash: "#pr=octo%2Fpurr%2F7", initialPr: null, linkedRef: prA, linkedOverWire: true },
      );
      // Back to the landing while the link is read.
      history.replaceState(null, "", " ");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(useUi.getState().pr).toBeNull();
      expect(useUi.getState().tabs).toEqual([]);
      expect(useUi.getState().pendingLink).toBeNull();
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "a signed-in boot answer already cached does not drop a link the server is reading",
    async () => {
      const { useUi } = await bootApp(
        { session: { tabs: [], activeTab: null } },
        {
          hash: "#pr=octo%2Fpurr%2F7",
          initialPr: null,
          signedIn: true,
          linkedRef: prA,
          linkedOverWire: true,
        },
      );
      await waitFor(() => expect(useUi.getState().pr).toEqual(prA));
      expect(useUi.getState().tabs).toEqual([prA]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "a boot answer naming another PR waits for the link, which is the route",
    async () => {
      const { useUi } = await bootApp(
        { session: { tabs: [], activeTab: null } },
        { hash: "#pr=octo%2Fpurr%2F7", initialPr: prB, linkedRef: prA, linkedOverWire: true },
      );
      await waitFor(() => expect(useUi.getState().pr).toEqual(prA));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(useUi.getState().tabs).toEqual([prA]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "a link whose first reading is discarded is read again and opens",
    async () => {
      const { useUi } = await bootApp(
        { session: { tabs: [], activeTab: null } },
        {
          hash: "#pr=octo%2Fpurr%2F7",
          initialPr: null,
          linkedRef: prA,
          linkedOverWire: true,
          discardFirstReading: true,
        },
      );
      await waitFor(() => expect(useUi.getState().pr).toEqual(prA));
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it("opens the pane as well, once the app is mounted", async () => {
    const { useUi } = await bootApp(savedOnACommit, {
      hash: "#pr=L7&commit=overview",
      initialPr: null,
    });
    await waitFor(() => expect(useUi.getState().conversationOpen).toBe(true));
    expect(useUi.getState().scope).toBe("head");
  });
});

describe("a locator link opens its PR at once", () => {
  /** Counts the server's link readings, answering any other request as the stubs below do. */
  const countReadings = () => {
    const readings: string[] = [];
    const onFetch = (path: string): Promise<Response> | undefined => {
      if (path === "/api/prs/resolve") readings.push(path);
      return undefined;
    };
    return { readings, onFetch };
  };

  it("at boot, the store opens the link's tab by its locator alone, before anything mounts", async () => {
    const { useUi } = await bootStore(
      { session: { tabs: [prA], activeTab: key(prA) } },
      "#pr=L9&view=split",
    );
    expect(useUi.getState().pr).toEqual({ locator: "L9" });
    expect(useUi.getState().tabs).toEqual([prA, { locator: "L9" }]);
    expect(useUi.getState().view).toBe("split");
    expect(useUi.getState().pendingLink).toBeNull();
  });

  it(
    "at boot, its tab takes the PR's details from its session, with no reading of the link",
    async () => {
      const { readings, onFetch } = countReadings();
      const { useUi } = await bootApp(
        { session: { tabs: [prA], activeTab: key(prA) } },
        { hash: "#pr=L9", initialPr: null, onFetch },
      );
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      expect(useUi.getState().tabs).toEqual([prA, prC]);
      expect(readings).toEqual([]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "on a hash change, the tab opens in the same task, with no reading of the link",
    async () => {
      const { readings, onFetch } = countReadings();
      const { useUi } = await bootApp(
        { session: { tabs: [prA], activeTab: key(prA) } },
        { initialPr: null, onFetch },
      );
      await waitFor(() => expect(useUi.getState().pr).toEqual(prA));
      history.pushState(null, "", "#pr=L9");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      expect(useUi.getState().pr?.locator).toBe("L9");
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      expect(readings).toEqual([]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "a tab still waiting for its session is named Loading…, never undefined, in the strip and the finder",
    async () => {
      const { useUi, openExclusiveModal } = await bootApp(
        { session: { tabs: [prA], activeTab: key(prA) } },
        {
          hash: "#pr=L9",
          initialPr: null,
          // The session never answers: the tab keeps loading.
          onFetch: (path) =>
            path.includes("/session") ? new Promise<Response>(() => {}) : undefined,
          seedSessions: false,
        },
      );
      expect(useUi.getState().pr).toEqual({ locator: "L9" });
      await screen.findByText("Opening the PR…");
      expect(screen.getAllByText("Loading…").length).toBeGreaterThan(0);
      openExclusiveModal("selector");
      await screen.findByRole("dialog");
      const named = [
        document.body.textContent ?? "",
        ...[...document.querySelectorAll("[aria-label]")].map(
          (node) => node.getAttribute("aria-label") ?? "",
        ),
        ...[...document.querySelectorAll("[title]")].map(
          (node) => node.getAttribute("title") ?? "",
        ),
      ];
      expect(named.filter((text) => /undefined|NaN/.test(text))).toEqual([]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it.each([
    ["a malformed locator", "unresolved", "invalid PR locator"],
    ["another host's locator", "not-on-host", "this purr serves github.com, not ghe.example"],
  ] as const)(
    "%s, refused when the server reads it, closes its tab the way any PR that cannot open does",
    async (_name, refusal, reason) => {
      const { useUi } = await bootApp(
        { session: { tabs: [], activeTab: null } },
        {
          hash: "#pr=bogus",
          initialPr: null,
          prScoped: true,
          seedSessions: false,
          onFetch: (path) =>
            path === "/api/prs/resolve"
              ? Promise.resolve(
                  new Response(JSON.stringify({ ref: null, refusal, reason }), { status: 200 }),
                )
              : path.startsWith("/api/pr/bogus/")
                ? Promise.reject(new Error(`the refused PR was asked for ${path}`))
                : undefined,
        },
      );
      expect(useUi.getState().pr).toEqual({ locator: "bogus" });
      const entries = history.length;
      await waitFor(() => expect(useUi.getState().tabs).toEqual([]));
      expect(useUi.getState().toast?.message).toBe(`Could not open the PR: ${reason}`);
      expect(location.hash).toBe("");
      expect(history.length).toBe(entries);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it("a saved tab with only its locator restores as it was saved", async () => {
    const { useUi } = await bootStore({ session: { tabs: [{ locator: "L9" }], activeTab: "L9" } });
    expect(useUi.getState().tabs).toEqual([{ locator: "L9" }]);
    expect(useUi.getState().pr).toEqual({ locator: "L9" });
  });

  it(
    "a saved tab with only its locator loads and takes its details",
    async () => {
      const { useUi } = await bootApp(
        { session: { tabs: [{ locator: "L9" }], activeTab: "L9" } },
        { initialPr: null },
      );
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      expect(useUi.getState().tabs).toEqual([prC]);
    },
    BOOT_APP_TIMEOUT_MS,
  );
});

describe("a legacy owner/repo/number link is read by the server, leaving the screen alone", () => {
  const LEGACY_L9 = "#pr=octo%2Fgadgets%2F9";
  /** Boots on L7 (prA); the server reads a legacy link as L9 (prC) after 50 ms. */
  const bootOnL7 = async (
    options: { tabs?: PrRefPayload[]; linkRefused?: boolean; active?: PrRefPayload } = {},
  ) => {
    const active = options.active ?? prA;
    const store = await bootApp(
      { session: { tabs: options.tabs ?? [prA], activeTab: key(active) } },
      {
        initialPr: null,
        linkedRef: prC,
        linkedOverWire: true,
        ...(options.linkRefused ? { linkRefused: true } : {}),
      },
    );
    await waitFor(() => expect(store.useUi.getState().pr).toEqual(active));
    await waitFor(() => expect(location.hash).toContain(`pr=${active.locator}`));
    return store;
  };
  /** Follows a legacy link, as a click on it does: a new history entry, then a hash change. */
  const follow = (hash: string): void => {
    history.pushState(null, "", hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  };
  /** Waits past the link's answer. */
  const afterTheAnswer = () => new Promise((resolve) => setTimeout(resolve, 150));

  it(
    "keeps the view on screen, mounted, while it is read, then opens the PR",
    async () => {
      const { useUi } = await bootOnL7();
      const panel = document.getElementById("active-pr-panel");
      follow(LEGACY_L9);
      expect(useUi.getState().pr).toEqual(prA);
      expect(useUi.getState().stash[key(prA)]).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(document.getElementById("active-pr-panel")).toBe(panel);
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      expect(useUi.getState().tabs).toEqual([prA, prC]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "replaces its own history entry with the PR's locator, so the first Back leaves the PR",
    async () => {
      const { useUi } = await bootOnL7();
      follow(LEGACY_L9);
      const entries = history.length;
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      await waitFor(() => expect(new URLSearchParams(location.hash.slice(1)).get("pr")).toBe("L9"));
      expect(history.length).toBe(entries);
      const back = new Promise((resolve) =>
        window.addEventListener("hashchange", resolve, { once: true }),
      );
      history.back();
      await back;
      await waitFor(() => expect(useUi.getState().pr).toEqual(prA));
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "to the open PR, follows its view like any link within the PR",
    async () => {
      const { useUi } = await bootOnL7({ tabs: [prA, prC], active: prC });
      expect(useUi.getState().view).toBe("unified");
      const entries = history.length;
      follow(`${LEGACY_L9}&view=split`);
      await waitFor(() => expect(useUi.getState().view).toBe("split"));
      expect(useUi.getState().pr).toEqual(prC);
      expect(new URLSearchParams(location.hash.slice(1)).get("pr")).toBe("L9");
      expect(history.length).toBe(entries + 1);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it.each([
    ["selecting another tab", async ({ openTab }: Store) => openTab(prB)],
    ["going to Browse", async ({ showLanding }: Store) => showLanding()],
    ["switching the scope", async () => (await import("./actions.ts")).switchScope("c1oid")],
  ])(
    "is dropped once the reader navigates: %s",
    async (_name, navigate) => {
      const store = await bootOnL7({ tabs: [prA, prB] });
      follow(LEGACY_L9);
      await navigate(store);
      await afterTheAnswer();
      expect(store.useUi.getState().tabs).toEqual([prA, prB]);
      expect(store.useUi.getState().pr?.locator).not.toBe("L9");
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "a failed read says why and leaves the screen and history as they are",
    async () => {
      const { useUi } = await bootOnL7({ linkRefused: true });
      follow(LEGACY_L9);
      const entries = history.length;
      await waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("Could not open the link: no such PR"),
      );
      expect(useUi.getState().pr).toEqual(prA);
      expect(useUi.getState().tabs).toEqual([prA]);
      expect(history.length).toBe(entries);
      expect(location.hash).toBe(LEGACY_L9);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "at boot, opens the PR once read, in its own history entry",
    async () => {
      const { useUi } = await bootApp(
        { session: { tabs: [prA], activeTab: key(prA) } },
        { hash: LEGACY_L9, initialPr: null, linkedRef: prC, linkedOverWire: true },
      );
      const entries = history.length;
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      await waitFor(() => expect(new URLSearchParams(location.hash.slice(1)).get("pr")).toBe("L9"));
      expect(history.length).toBe(entries);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "at boot, waits behind the splash, where the reader's keys do nothing, then opens the PR",
    async () => {
      const { useUi } = await bootApp(
        { session: { tabs: [prA], activeTab: key(prA) } },
        { hash: LEGACY_L9, initialPr: null, linkedRef: prC, linkedOverWire: true },
      );
      expect(screen.getByText("Starting purr…")).toBeDefined();
      fireEvent.keyDown(document.body, { key: "k", metaKey: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.getByText("Starting purr…")).toBeDefined();
      expect(useUi.getState().activeModal).toBeNull();
      expect(useUi.getState().pr).toBeNull();
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      expect(useUi.getState().activeModal).toBeNull();
      expect(screen.queryByText("Starting purr…")).toBeNull();
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "at boot, a refused link gives its history entry to the landing, so Back never returns to it",
    async () => {
      const { useUi } = await bootApp(
        { session: { tabs: [prA], activeTab: key(prA) } },
        {
          hash: LEGACY_L9,
          initialPr: null,
          linkedRef: prC,
          linkedOverWire: true,
          linkRefused: true,
        },
      );
      const entries = history.length;
      await waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("Could not open the link: no such PR"),
      );
      await waitFor(() => expect(useUi.getState().routeSettled).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(useUi.getState().pr).toBeNull();
      expect(location.hash).toBe("");
      expect(history.length).toBe(entries);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "later, a step that leaves the URL alone does not drop the answer (an accepted window: a localhost read of milliseconds)",
    async () => {
      const { useUi, openExclusiveModal } = await bootOnL7();
      follow(LEGACY_L9);
      openExclusiveModal("settings");
      // The answer still opens its PR, over the step taken meanwhile.
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "at boot under StrictMode, whose second mount reads the link again, opens the PR",
    async () => {
      const { useUi } = await bootApp(
        { session: { tabs: [], activeTab: null } },
        { hash: LEGACY_L9, initialPr: null, linkedRef: prC, linkedOverWire: true, strict: true },
      );
      await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
      expect(useUi.getState().tabs).toEqual([prC]);
    },
    BOOT_APP_TIMEOUT_MS,
  );

  it(
    "a reading under way when the app unmounts never navigates",
    async () => {
      const { useUi } = await bootOnL7();
      follow(LEGACY_L9);
      cleanup();
      await afterTheAnswer();
      expect(useUi.getState().pr).toEqual(prA);
      expect(useUi.getState().tabs).toEqual([prA]);
    },
    BOOT_APP_TIMEOUT_MS,
  );
});
