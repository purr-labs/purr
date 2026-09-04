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
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { BootPayload, PrRefPayload, UiStatePayload } from "@purr/api-types";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
const prB: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };
const prC: PrRefPayload = { owner: "octo", repo: "gadgets", number: 9 };

const key = ({ owner, repo, number }: PrRefPayload): string => `${owner}/${repo}#${number}`;

type Store = typeof import("./store.ts");

/**
 * Reloads the module graph with `served` as the ui-state store and `hash` as the
 * URL, then returns the freshly evaluated store — the state it comes back with
 * IS the state a relaunched purr would paint.
 */
const bootStore = async (served: UiStatePayload, hash = ""): Promise<Store> => {
  location.hash = hash;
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
  served: UiStatePayload,
  options: { hash?: string; initialPr?: PrRefPayload | null } = {},
): Promise<Store> => {
  const store = await bootStore(served, options.hash);
  const { App } = await import("./App.tsx");
  const { emptyReview, makeSession } = await import("./test/fixtures.tsx");
  const { reviewKey, sessionKey } = await import("./queries.ts");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], {
    initialPr: options.initialPr ?? null,
    currentRepo: null,
  } satisfies BootPayload);
  client.setQueryData(["recent-prs"], { prs: [] });
  for (const ref of [prA, prB, prC]) {
    client.setQueryData(sessionKey(ref), makeSession({ repo: `${ref.owner}/${ref.repo}` }));
    client.setQueryData(reviewKey(ref), emptyReview);
  }
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
  return store;
};

/** A saved session: two tabs open, the second one active, sitting on a file. */
const savedTwoTabs: UiStatePayload = {
  global: { tabs: [prA, prB], activeTab: key(prB) },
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
      global: { tabs: [prA], activeTab: key(prA) },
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
      global: { tabs: [prA], activeTab: key(prA) },
      prs: { [key(prA)]: { path: "src/widget.ts", dir: "src" } },
    });
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("restores the tab strip with NO active tab when the session ended on the landing", async () => {
    const { useUi } = await bootStore({
      global: { tabs: [prA, prB], activeTab: null },
      prs: {},
    });
    expect(useUi.getState().tabs).toEqual([prA, prB]);
    expect(useUi.getState().pr).toBeNull();
  });

  it("drops a saved active tab that is no longer in the saved strip", async () => {
    const { useUi } = await bootStore({
      global: { tabs: [prA], activeTab: key(prB) },
      prs: {},
    });
    expect(useUi.getState().tabs).toEqual([prA]);
    expect(useUi.getState().pr).toBeNull();
  });

  it("starts clean when nothing is saved", async () => {
    const { useUi, restoredActiveTab } = await bootStore({ global: {}, prs: {} });
    expect(useUi.getState().tabs).toEqual([]);
    expect(useUi.getState().pr).toBeNull();
    expect(restoredActiveTab).toBe(false);
  });

  it("restores global display prefs alongside the session", async () => {
    const { useUi } = await bootStore({
      global: { view: "split", wrap: false, treeView: true, searchCtx: 9 },
      prs: {},
    });
    const state = useUi.getState();
    expect(state.view).toBe("split");
    expect(state.wrap).toBe(false);
    expect(state.treeView).toBe(true);
    expect(state.searchCtx).toBe(9);
  });
});

describe("what wins the active tab", () => {
  it("a #pr= deep link wins, and the saved tabs stay open beside it", async () => {
    const { useUi, restoredActiveTab } = await bootStore(savedTwoTabs, "#pr=octo/gadgets/9");
    expect(useUi.getState().pr).toEqual(prC);
    expect(useUi.getState().tabs).toEqual([prA, prB, prC]);
    // A deep link is the user's own destination: it settles the route outright,
    // so `purr <pr>`'s pre-opened PR is never consulted (see usePrRoute).
    expect(restoredActiveTab).toBe(false);
  });

  it("a deep link to an ALREADY-saved tab activates it without duplicating the tab", async () => {
    const { useUi } = await bootStore(savedTwoTabs, "#pr=octo/purr/7");
    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().tabs).toEqual([prA, prB]);
    // ...and it still lands on that tab's saved place.
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("a deep link's own commit= scope outranks the tab's saved scope", async () => {
    const { useUi } = await bootStore(savedTwoTabs, "#pr=octo/purr/7&commit=head");
    expect(useUi.getState().scope).toBe("head");
  });

  it("marks a restored active tab as restored, so the CLI still gets its say", async () => {
    const { restoredActiveTab } = await bootStore(savedTwoTabs);
    expect(restoredActiveTab).toBe(true);
  });

  it("`purr <pr>` wins over the restored active tab, keeping every saved tab open", async () => {
    const { useUi } = await bootApp(savedTwoTabs, { initialPr: prC });
    await waitFor(() => expect(useUi.getState().pr).toEqual(prC));
    expect(useUi.getState().tabs).toEqual([prA, prB, prC]);
  });

  it("with no `purr <pr>` argument, the restored tab stays active", async () => {
    const { useUi } = await bootApp(savedTwoTabs, { initialPr: null });
    await waitFor(() => expect(screen.getByText("Add widgets")).toBeDefined());
    expect(useUi.getState().pr).toEqual(prB);
    expect(useUi.getState().tabs).toEqual([prA, prB]);
  });

  it("`purr <pr>` naming an ALREADY-saved tab just activates it", async () => {
    const { useUi } = await bootApp(savedTwoTabs, { initialPr: prA });
    await waitFor(() => expect(useUi.getState().pr).toEqual(prA));
    expect(useUi.getState().tabs).toEqual([prA, prB]);
    expect(useUi.getState().path).toBe("src/widget.ts");
  });
});
