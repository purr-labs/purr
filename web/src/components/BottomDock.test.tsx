import type { ReactElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { registerPaneHold } from "../lib/paneHolds.ts";
import { selectSearch, selectSearchOpen } from "../lib/searchTabs.ts";
import { readGlobal, resetUiState } from "../lib/uiState.ts";
import { WebOriginContext } from "../queries/auth.ts";
import { queryClient } from "../queryClient.ts";
import {
  closeRabbitHole,
  closeSearch,
  dockOccupant,
  openRabbitHole,
  openSearch,
  openTab,
  setInspectorTab,
  setRabbitHolePlacement,
  toggleSearch,
  updateSearch,
  useUi,
  type CommitTab,
} from "../store.ts";
import { fixtureRef, resetUi, testRef } from "../test/fixtures.tsx";
import { BASE_SEED, seedQueryData } from "../test/rabbitHoleFixture.ts";
import { BottomDock } from "./BottomDock.tsx";

const inProviders = (ui: ReactElement): ReactElement => (
  <QueryClientProvider client={queryClient}>
    <WebOriginContext.Provider value="https://github.com">{ui}</WebOriginContext.Provider>
  </QueryClientProvider>
);

const COMMIT: CommitTab = {
  tab: "octo/purr@c1",
  repoPath: "octo/purr",
  oid: "c1",
};

const panel = (): HTMLElement | null => document.querySelector("[data-search-panel]");
const searchInput = (): HTMLInputElement => screen.getByPlaceholderText("Search…");
const trace = (): HTMLElement => document.querySelector<HTMLElement>("[data-rabbit-dock]")!;
const tree = (): HTMLElement => document.querySelector<HTMLElement>('[role="tree"]')!;
const covered = (): boolean => trace().closest("[inert]") !== null;
const row = (key: string): HTMLElement =>
  document.querySelector<HTMLElement>(`[data-rabbit-appearance="${key}"]`)!;

const showSearch = (): void => act(() => openSearch());
const hideSearch = (): void => act(() => closeSearch());

const renderDock = async (): Promise<void> => {
  openRabbitHole(BASE_SEED);
  render(inProviders(<BottomDock />));
  await screen.findByRole("tree", { name: "Value flow tree" });
};

/** Expands the changed line 162 and selects its use in `src/store.ts`, which the PR doesn't touch. */
const selectUntouched = async (): Promise<void> => {
  fireEvent.click(within(row("app-162-1")).getByRole("button", { name: "Expand hop" }));
  await waitFor(() => expect(row("toast-use")).not.toBeNull());
  fireEvent.click(row("toast-use"));
};

// The dock loads the trace lazily: loaded here, no test waits for the import.
beforeAll(async () => {
  await import("./RabbitHole.tsx");
});

beforeEach(() => {
  resetUiState();
  resetDismissStackForTests();
  queryClient.clear();
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path: "src/components/OfflineIndicator.tsx",
    booted: true,
    rabbitHolePlacement: "dock",
  });
  seedQueryData();
});

afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
});

describe("the bottom slot", () => {
  it("shows search over a docked trace, and the trace as it was once search closes", async () => {
    await renderDock();
    await selectUntouched();
    fireEvent.keyDown(tree(), { key: "m" });
    fireEvent.change(screen.getByRole("textbox", { name: "Note label" }), {
      target: { value: "Check the banner" },
    });
    const list = tree();
    list.scrollTop = 120;

    showSearch();
    expect(panel()).not.toBeNull();
    expect(covered()).toBe(true);

    hideSearch();
    expect(panel()).toBeNull();
    expect(covered()).toBe(false);
    expect(tree()).toBe(list);
    expect(list.scrollTop).toBe(120);
    expect(row("toast-use").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Note label" }).value).toBe(
      "Check the banner",
    );
  });

  it("opens a docked trace over this tab's search, keeping its query", () => {
    openSearch();
    updateSearch({ query: "synced" });
    openRabbitHole(BASE_SEED);
    expect(selectSearch(useUi.getState())).toMatchObject({ open: false, query: "synced" });
    expect(dockOccupant(useUi.getState())).toBe("rabbit");
  });

  it.each(["peek", "inspector"] as const)("leaves search open beside a trace in %s", (place) => {
    setRabbitHolePlacement(place);
    openSearch();
    openRabbitHole(BASE_SEED);
    expect(selectSearchOpen(useUi.getState())).toBe(true);
    expect(dockOccupant(useUi.getState())).toBe("search");

    setRabbitHolePlacement("dock");
    expect(selectSearchOpen(useUi.getState())).toBe(false);
    expect(dockOccupant(useUi.getState())).toBe("rabbit");
  });

  it("closes no search when the placement changes with no trace open", () => {
    openSearch();
    setRabbitHolePlacement("peek");
    setRabbitHolePlacement("dock");
    expect(selectSearchOpen(useUi.getState())).toBe(true);
  });

  it("keeps the search of a tab the reader comes back to over an open trace", () => {
    openSearch();
    openTab(testRef(2));
    openRabbitHole(BASE_SEED);
    openTab(fixtureRef);
    expect(dockOccupant(useUi.getState())).toBe("search");
  });

  it("counts an Inspector trace in a commit tab as docked", () => {
    setRabbitHolePlacement("inspector");
    useUi.setState({ activeCommit: COMMIT });
    openSearch();
    openRabbitHole(BASE_SEED);
    expect(selectSearchOpen(useUi.getState())).toBe(false);
    expect(dockOccupant(useUi.getState())).toBe("rabbit");
  });

  it("writes no scroll to a covered trace, and moves nothing when it shows again", async () => {
    await renderDock();
    await selectUntouched();
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    showSearch();
    scrolled.mockClear();
    act(() => useUi.setState({ view: "split" }));
    act(() => useUi.setState({ view: "unified" }));
    expect(scrolled).not.toHaveBeenCalled();
    hideSearch();
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("brings a row selected while covered into view once the trace shows", async () => {
    await renderDock();
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    showSearch();
    scrolled.mockClear();
    fireEvent.keyDown(tree(), { key: "k" });
    expect(scrolled).not.toHaveBeenCalled();
    hideSearch();
    expect(scrolled.mock.contexts).toContain(row("app-159-1"));
  });

  it("hides a covered trace's menu and tooltip", async () => {
    await renderDock();
    fireEvent.click(screen.getByRole("button", { name: "Value flow placement" }));
    await screen.findByRole("menu");
    showSearch();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    hideSearch();
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.mouseEnter(screen.getByRole("button", { name: "Close value flow" }));
    await screen.findByRole("tooltip");
    showSearch();
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });

  it("leaves Escape to search while a composer of the trace is covered", async () => {
    await renderDock();
    await selectUntouched();
    fireEvent.keyDown(tree(), { key: "m" });
    showSearch();
    fireEvent.keyDown(searchInput(), { key: "Escape" });
    expect(selectSearchOpen(useUi.getState())).toBe(false);
    const label = screen.getByRole("textbox", { name: "Note label" });
    fireEvent.keyDown(label, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Note label" })).toBeNull();
  });

  it("remembers search's height apart from the trace's", async () => {
    await renderDock();
    const traceHeight = trace().style.getPropertyValue("--dock-height");
    showSearch();
    const handle = screen.getByRole("separator", { name: "Resize search" });
    expect(panel()!.style.getPropertyValue("--dock-height")).toBe("360px");
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(panel()!.style.getPropertyValue("--dock-height")).toBe("376px");
    expect(readGlobal().searchDockHeight).toBe(376);
    expect(trace().style.getPropertyValue("--dock-height")).toBe(traceHeight);
  });

  it("takes focus when it opens, not when the reader comes back to its tab", () => {
    render(inProviders(<BottomDock />));
    showSearch();
    expect(document.activeElement).toBe(searchInput());

    act(() => openTab(testRef(2)));
    expect(panel()).toBeNull();
    act(() => openTab(fixtureRef));
    expect(panel()).not.toBeNull();
    expect(document.activeElement).toBe(document.body);

    showSearch();
    expect(document.activeElement).toBe(searchInput());
  });
});

describe("the diff's place", () => {
  /** What the slot showed each time the diff's panes were asked to hold. */
  let heldAt: ReturnType<typeof dockOccupant>[] = [];
  let withdraw = (): void => {};
  beforeEach(() => {
    heldAt = [];
    withdraw = registerPaneHold("main", {
      shift: () => {},
      begin: () => {
        heldAt.push(dockOccupant(useUi.getState()));
        return { extend: () => {} };
      },
    });
  });
  afterEach(() => withdraw());

  /** Runs `change`, answering what the slot showed when the panes were held. */
  const holdsOf = (change: () => void): typeof heldAt => {
    heldAt = [];
    change();
    return heldAt;
  };

  it("is held once, before each change of what the slot shows", () => {
    expect(holdsOf(() => openSearch())).toEqual([null]);
    expect(holdsOf(() => openRabbitHole(BASE_SEED))).toEqual(["search"]);
    expect(holdsOf(() => openSearch())).toEqual(["rabbit"]);
    expect(holdsOf(closeSearch)).toEqual(["search"]);
    expect(holdsOf(closeRabbitHole)).toEqual(["rabbit"]);
    expect(holdsOf(toggleSearch)).toEqual([null]);
    expect(holdsOf(toggleSearch)).toEqual(["search"]);
  });

  it("is held when the trace leaves the slot for the Inspector or a floating card, and comes back", () => {
    openRabbitHole(BASE_SEED);
    expect(holdsOf(() => setRabbitHolePlacement("peek"))).toEqual(["rabbit"]);
    expect(holdsOf(() => setRabbitHolePlacement("dock"))).toEqual([null]);
    expect(holdsOf(() => setInspectorTab("rabbit"))).toEqual(["rabbit"]);
    expect(dockOccupant(useUi.getState())).toBeNull();
  });

  it("is not held when the slot shows the same thing", () => {
    expect(holdsOf(closeSearch)).toEqual([]);
    openSearch();
    expect(holdsOf(() => openSearch())).toEqual([]);
    expect(holdsOf(() => setRabbitHolePlacement("peek"))).toEqual([]);
    expect(holdsOf(() => openRabbitHole(BASE_SEED))).toEqual([]);
    expect(holdsOf(closeRabbitHole)).toEqual([]);
    expect(holdsOf(() => setInspectorTab("convo"))).toEqual([]);
  });
});
