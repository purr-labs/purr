import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrRefPayload } from "@purr/api-types";
import type { PrTab } from "./lib/prRef.ts";
import { EMPTY_FILE_FILTER, fileFilter } from "./lib/files.ts";
import { EMPTY_VISITS } from "./lib/visitList.ts";

import { resetUi } from "./test/fixtures.tsx";
import { TOOLTIP_TRIGGER_ATTR } from "./lib/tooltipNesting.ts";
import {
  flushUiState,
  persistPr,
  readGlobal,
  readPr,
  readSession,
  resetUiState,
  setUiStateTransport,
  type GlobalUiState,
} from "./lib/uiState.ts";
import {
  beginLineSelection,
  closeActiveModal,
  closeFileComposer,
  closePanelById,
  closeTab,
  dragLineSelection,
  expandThread,
  findCurrentStart,
  loadLargeDiff,
  markSeen,
  moveTab,
  moveTabs,
  openExclusiveModal,
  openSearchSheet,
  openSplitPanel,
  openTab,
  openTabBackground,
  projectFind,
  setActivePanel,
  setActivePanelPath,
  setCommentsMode,
  setFileSort,
  setGroupByDirectory,
  setSessionsMenuOpen,
  setTabActing,
  setThreadCollapsed,
  showLanding,
  toggleCommentsCollapsed,
  toggleConversation,
  toggleExclusiveModal,
  toggleSessionsMenu,
  type UiState,
  upsertTabIdentity,
  showsRemovals,
  useUi,
} from "./store.ts";
import { selectSearch } from "./lib/searchTabs.ts";

const prA: PrRefPayload = {
  locator: "L1",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
};
const prB: PrRefPayload = {
  locator: "L3",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 3,
};

/**
 * Re-evaluates the store module with `patch` in the ui-state cache and returns
 * its initial state — the only way to exercise the boot initialisers, which run
 * once, at module evaluation. `vi.resetModules` yields a fresh `lib/uiState.ts`
 * too, so the seed has to go through the fresh copy the fresh store will read.
 */
const bootWith = async (patch: Partial<GlobalUiState>): Promise<UiState> => {
  vi.resetModules();
  const uiState = await import("./lib/uiState.ts");
  uiState.persistGlobal(patch);
  const fresh = await import("./store.ts");
  return fresh.useUi.getState();
};

describe("PR tabs", () => {
  // The ui-state cache these tests read and seed is reset by src/test/setup.ts.
  beforeEach(() => resetUi({ pr: null, tabs: [], stash: {} }));

  it("opening a PR adds a tab; opening it again is deduplicated", () => {
    openTab(prA);
    openTab(prA);
    expect(useUi.getState().tabs).toEqual([prA]);
    expect(useUi.getState().pr).toEqual(prA);
  });

  it("preserves each tab's UI state across switches", () => {
    openTab(prA);
    useUi.setState({
      scope: "c1oid",
      filter: fileFilter("^src/.*\\.ts$", { regex: true, caseSensitive: true }),
    });
    setActivePanelPath("src/widget.ts");

    openTab(prB);
    // B starts fresh.
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBeNull();
    expect(useUi.getState().filter).toEqual(EMPTY_FILE_FILTER);
    setActivePanelPath("README.md");

    openTab(prA);
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().filter).toEqual({
      query: "^src/.*\\.ts$",
      regex: true,
      caseSensitive: true,
    });

    openTab(prB);
    expect(useUi.getState().path).toBe("README.md");
  });

  it("stashes and restores loaded large diffs per tab", () => {
    openTab(prA);
    loadLargeDiff("pnpm-lock.yaml");
    loadLargeDiff("pnpm-lock.yaml"); // idempotent
    expect(useUi.getState().loadedLargeDiffs).toEqual(new Set(["pnpm-lock.yaml"]));

    openTab(prB);
    // B starts with nothing loaded.
    expect(useUi.getState().loadedLargeDiffs.size).toBe(0);

    openTab(prA);
    expect(useUi.getState().loadedLargeDiffs.has("pnpm-lock.yaml")).toBe(true);
  });

  it("keeps each tab's own visit list, and drops the navigation cursor on a switch", () => {
    openTab(prA);
    const place = {
      kind: "file-start" as const,
      scope: "head",
      panelId: "main",
      dir: null,
      path: "a.ts",
    };
    useUi.setState({
      visits: { stack: [place], at: 0 },
      navCursor: { scope: "head", panelId: "main", path: "a.ts", target: { kind: "file" } },
    });

    openTab(prB);
    expect(useUi.getState().visits).toEqual(EMPTY_VISITS);
    expect(useUi.getState().navCursor).toBeNull();

    openTab(prA);
    expect(useUi.getState().visits).toEqual({ stack: [place], at: 0 });
    expect(useUi.getState().navCursor).toBeNull();
  });

  it("stashes and restores the Blame panel per tab", () => {
    openTab(prA);
    useUi.setState({
      blamePanelOpen: true,
      blameTarget: { path: "src/widget.ts", side: "RIGHT", line: 4 },
    });

    openTab(prB);
    // B starts fresh: no blame target carried over from A.
    expect(useUi.getState().blamePanelOpen).toBe(false);
    expect(useUi.getState().blameTarget).toBeNull();

    openTab(prA);
    expect(useUi.getState().blamePanelOpen).toBe(true);
    expect(useUi.getState().blameTarget).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 4,
    });
  });

  it("closing a tab drops its live state but keeps its persisted place", () => {
    openTab(prA);
    useUi.setState({ scope: "c1oid", filter: fileFilter("widget") });
    setActivePanelPath("src/widget.ts");
    openTab(prB);
    closeTab(prA);
    expect(useUi.getState().tabs).toEqual([prB]);
    openTab(prA);
    // The stash entry is gone, so session-only state (the filter) is back to
    // its default — but the persisted place (scope, file) comes back. That is
    // the point of the durable store, and it is what reopening a PR already
    // did for its split layout before the store existed.
    expect(useUi.getState().filter).toEqual(EMPTY_FILE_FILTER);
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().scope).toBe("c1oid");
  });

  it("persists the tab strip and the active tab; closing the last tab clears both", () => {
    openTab(prA);
    openTab(prB);
    expect(readSession().tabs).toEqual([prA, prB]);
    expect(readSession().activeTab).toBe(prB.locator);

    closeTab(prB);
    expect(readSession().tabs).toEqual([prA]);
    expect(readSession().activeTab).toBe(prA.locator);

    closeTab(prA);
    expect(readSession().tabs).toEqual([]);
    expect(readSession().activeTab).toBeNull();
  });

  it("closing the active tab activates its neighbour at that neighbour's PERSISTED place", () => {
    // prA has a saved place but was never opened in this session — exactly the
    // state a tab restored into the strip at boot is in.
    persistPr(prA, { scope: "c9oid", path: "src/saved.ts", dir: null });
    useUi.setState({ tabs: [prA, prB] });
    openTab(prB);
    closeTab(prB);
    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().path).toBe("src/saved.ts");
    expect(useUi.getState().scope).toBe("c9oid");
  });

  it("navigating to the landing persists a null active tab, keeping the strip", () => {
    openTab(prA);
    showLanding();
    expect(readSession().tabs).toEqual([prA]);
    expect(readSession().activeTab).toBeNull();
  });

  it("closing the active tab activates its neighbor with its state intact", () => {
    openTab(prA);
    setActivePanelPath("src/widget.ts");
    openTab(prB);
    closeTab(prB);
    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("closing the last tab shows the landing", () => {
    openTab(prA);
    closeTab(prA);
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().tabs).toEqual([]);
  });

  it("closing an inactive tab leaves the active one untouched", () => {
    openTab(prA);
    openTab(prB);
    setActivePanelPath("README.md");
    closeTab(prA);
    expect(useUi.getState().pr).toEqual(prB);
    expect(useUi.getState().path).toBe("README.md");
    expect(useUi.getState().tabs).toEqual([prB]);
  });

  it("navigating to the landing keeps tabs and restores state on return", () => {
    openTab(prA);
    setActivePanelPath("src/widget.ts");
    showLanding();
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().tabs).toEqual([prA]);
    openTab(prA);
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("restores a saved panel layout when reopening a PR", () => {
    persistPr(prA, {
      layout: {
        dock: null,
        panels: [
          { id: "panel-1", path: "a.ts", dir: null },
          { id: "panel-2", path: "b.ts", dir: null },
        ],
        active: "panel-2",
      },
    });
    openTab(prA);
    const { panels, path } = useUi.getState();
    expect(panels.panels.map((panel) => panel.path)).toEqual(["a.ts", "b.ts"]);
    expect(panels.active).toBe("panel-2");
    expect(path).toBe("b.ts");
  });

  it("ignores a saved layout that describes no panels", () => {
    // Layout values are opaque JSON to the server, so a nonsense one (a
    // hand-edited state file, or a future schema) has to be caught here.
    persistPr(prA, { layout: { dock: null, panels: [], active: "panel-1" } });
    openTab(prA);
    expect(useUi.getState().panels.panels).toHaveLength(1);
    expect(useUi.getState().path).toBeNull();
  });
});

const prC: PrRefPayload = {
  locator: "L11",
  repoPath: "octo/gadgets",
  repoName: "gadgets",
  repoOwner: "octo",
  number: 11,
};

/** The strip's tabs, as a plain array to compare against. */
const refs = (): PrTab[] => [...useUi.getState().tabs];

// The identity each tab is served as (PR 4a): remembered so a restored tab
// names it on its first acting request.
describe("tabActing — the identity each tab is served as", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [], stash: {} }));

  it("tabActing is pruned with tabs", () => {
    openTab(prA);
    openTab(prB);
    setTabActing(prA.locator, "u-work");
    setTabActing(prB.locator, "u-home");
    expect(readSession().tabActing).toEqual({
      [prA.locator]: "u-work",
      [prB.locator]: "u-home",
    });

    closeTab(prB);
    expect(readSession().tabActing).toEqual({ [prA.locator]: "u-work" });
    expect(useUi.getState().tabActing).toEqual({ [prA.locator]: "u-work" });

    closeTab(prA);
    expect(readSession().tabActing).toEqual({});
  });

  it("a PR with no tab is remembered in memory but never persisted", async () => {
    const written: Record<string, unknown>[] = [];
    setUiStateTransport(async (path, body) => {
      if (path === "/api/ui-state/session") written.push(JSON.parse(body));
      return new Response("{}");
    });
    openTab(prA);
    setTabActing(prA.locator, "u-work");
    setTabActing(prB.locator, "u-home");
    await flushUiState();
    expect(useUi.getState().tabActing[prB.locator]).toBe("u-home");
    // What the file gets, not just what a validated read keeps.
    expect(written.at(-1)?.tabActing).toEqual({ [prA.locator]: "u-work" });
    expect(readSession().tabActing).toEqual({ [prA.locator]: "u-work" });
    // Opened later, the tab is persisted with it.
    openTab(prB);
    expect(readSession().tabActing).toEqual({
      [prA.locator]: "u-work",
      [prB.locator]: "u-home",
    });
  });

  it("an unchanged identity is the same state, and null forgets it", () => {
    openTab(prA);
    setTabActing(prA.locator, "u-work");
    const before = useUi.getState();
    setTabActing(prA.locator, "u-work");
    expect(useUi.getState()).toBe(before);
    setTabActing(prA.locator, null);
    expect(useUi.getState().tabActing).toEqual({});
    expect(readSession().tabActing).toEqual({});
  });

  it("restores the remembered identity of each restored tab at boot", async () => {
    vi.resetModules();
    const uiState = await import("./lib/uiState.ts");
    uiState.persistSession({
      tabs: [prA, prB],
      tabActing: { [prA.locator]: "u-work" },
    });
    const fresh = await import("./store.ts");
    expect(fresh.useUi.getState().tabActing).toEqual({ [prA.locator]: "u-work" });
  });

  it("a strip restored from a file without tabActing remembers no identity", async () => {
    vi.resetModules();
    const uiState = await import("./lib/uiState.ts");
    uiState.persistSession({ tabs: [prA, prB] });
    const fresh = await import("./store.ts");
    expect(fresh.useUi.getState().tabs).toEqual([prA, prB]);
    expect(fresh.useUi.getState().tabActing).toEqual({});
  });
});

describe("moveTab — reordering the strip", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [], stash: {} }));

  it("moves the first tab to last and back, splicing rather than swapping", () => {
    useUi.setState({ tabs: [prA, prB, prC] });
    moveTab(0, 2);
    // A SWAP would have produced [prC, prB, prA]; a splice slides the rest left.
    expect(refs()).toEqual([prB, prC, prA]);
    moveTab(2, 0);
    expect(refs()).toEqual([prA, prB, prC]);
  });

  it("moves a middle tab left by one", () => {
    useUi.setState({ tabs: [prA, prB, prC] });
    moveTab(1, 0);
    expect(refs()).toEqual([prB, prA, prC]);
  });

  it("is a reference-identical no-op for the same index and for an out-of-range one", () => {
    useUi.setState({ tabs: [prA, prB] });
    const before = useUi.getState().tabs;
    moveTab(1, 1);
    expect(useUi.getState().tabs).toBe(before);
    moveTab(0, 2); // `to` past the end
    expect(useUi.getState().tabs).toBe(before);
    moveTab(0, -1);
    expect(useUi.getState().tabs).toBe(before);
    moveTab(5, 0); // `from` past the end
    expect(useUi.getState().tabs).toBe(before);
    moveTab(-1, 0);
    expect(useUi.getState().tabs).toBe(before);
  });

  it("keeps the ACTIVE tab active, its stashed state, and every identity snapshot", () => {
    openTab(prA);
    setActivePanelPath("src/widget.ts");
    openTab(prB);
    openTab(prC);
    upsertTabIdentity(prA, { title: "A's title", asOf: "2026-09-03T00:00:00Z" });
    upsertTabIdentity(prC, { title: "C's title", asOf: "2026-09-03T00:00:00Z" });

    moveTab(2, 0); // the ACTIVE tab (prC) to the front

    expect(refs()).toEqual([prC, prA, prB]);
    expect(useUi.getState().pr).toEqual(prC);
    expect(useUi.getState().identities[prA.locator]?.title).toBe("A's title");
    expect(useUi.getState().identities[prC.locator]?.title).toBe("C's title");
    // Per-tab state is keyed by ref, never by position: prA's stashed file
    // survives its new index.
    openTab(prA);
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("persists the new order through the session bucket, keeping activeTab and tabIdentities", () => {
    openTab(prA);
    openTab(prB);
    upsertTabIdentity(prA, { title: "A's title", asOf: "2026-09-03T00:00:00Z" });
    expect(readSession().tabs).toEqual([prA, prB]);

    moveTab(0, 1);

    // The ONE session write the subscription already makes carries all three.
    expect(readSession().tabs).toEqual([prB, prA]);
    expect(readSession().activeTab).toBe(prB.locator);
    expect(readSession().tabIdentities?.[prA.locator]?.title).toBe("A's title");
  });

  it("round-trips the reordered strip through a boot-shaped read of the session bucket", () => {
    useUi.setState({ tabs: [prA, prB, prC] });
    moveTab(0, 2);
    // Re-read exactly as boot does (`readSession`, which re-validates), then
    // feed that back in: the order a relaunch restores is the moved one.
    const restored = readSession().tabs;
    resetUi({ pr: null, tabs: [], stash: {} });
    useUi.setState({ tabs: restored ?? [] });
    expect(refs()).toEqual([prB, prC, prA]);
  });
});

describe("moveTabs — dragging a contiguous block", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [], stash: {} }));

  it("moves a contiguous block of keys to a new index, preserving their relative order", () => {
    useUi.setState({ tabs: [prA, prB, prC] });
    moveTabs([prC.locator, prA.locator], 0);
    // prA and prC move as a block, IN THE ORDER THEY APPEARED (prA before
    // prC), not in the order their keys were listed.
    expect(refs()).toEqual([prA, prC, prB]);
  });

  it("computes `to` against the REMAINING array, after the moved keys are pulled out", () => {
    useUi.setState({ tabs: [prA, prB, prC] });
    // Removing prA leaves [prB, prC]; inserting the one-tab block at index 1
    // lands it between prB and prC.
    moveTabs([prA.locator], 1);
    expect(refs()).toEqual([prB, prA, prC]);
  });

  it("clamps an out-of-range `to` rather than throwing", () => {
    useUi.setState({ tabs: [prA, prB, prC] });
    moveTabs([prA.locator], 99);
    expect(refs()).toEqual([prB, prC, prA]);
    moveTabs([prA.locator], -5);
    expect(refs()).toEqual([prA, prB, prC]);
  });

  it("an empty key set, or a key set matching nothing, is a reference-identical no-op", () => {
    useUi.setState({ tabs: [prA, prB, prC] });
    const before = useUi.getState().tabs;
    moveTabs([], 1);
    expect(useUi.getState().tabs).toBe(before);
    moveTabs(["octo/nope#1"], 1);
    expect(useUi.getState().tabs).toBe(before);
  });

  it("is otherwise a permutation only — identities, stash and the active tab are untouched", () => {
    openTab(prA);
    openTab(prB);
    openTab(prC);
    upsertTabIdentity(prC, { title: "C's title", asOf: "2026-09-03T00:00:00Z" });
    moveTabs([prB.locator, prC.locator], 0);
    expect(refs()).toEqual([prB, prC, prA]);
    expect(useUi.getState().pr).toEqual(prC);
    expect(useUi.getState().identities[prC.locator]?.title).toBe("C's title");
  });
});

describe("split panels", () => {
  beforeEach(() => resetUi({ path: "a.ts" }));

  it("keeps `path` in lockstep with the active panel", () => {
    const first = useUi.getState().panels.active;
    openSplitPanel("b.ts");
    expect(useUi.getState().path).toBe("b.ts");
    expect(useUi.getState().panels.panels).toHaveLength(2);

    setActivePanel(first);
    expect(useUi.getState().path).toBe("a.ts");

    setActivePanelPath("c.ts");
    expect(useUi.getState().panels.panels.map((panel) => panel.path)).toEqual(["c.ts", "b.ts"]);
  });

  it("closing the active panel moves selection to the surviving panel", () => {
    const second = openSplitPanel("b.ts");
    closePanelById(second);
    expect(useUi.getState().path).toBe("a.ts");
    expect(useUi.getState().panels.panels).toHaveLength(1);
  });

  it("closing a panel deletes its find state", () => {
    const second = openSplitPanel("b.ts");
    projectFind(second, { open: true, query: "test", current: null });
    expect(useUi.getState().find[second]).toBeDefined();

    closePanelById(second);
    expect(useUi.getState().find[second]).toBeUndefined();
  });

  it("resets line focus and composer when the panel selection changes", () => {
    const first = useUi.getState().panels.active;
    useUi.setState({ focusLine: "RIGHT:3", composer: { path: "a.ts", side: "RIGHT", line: 3 } });
    const second = openSplitPanel("b.ts");
    expect(useUi.getState().focusLine).toBeNull();
    expect(useUi.getState().composer).toBeNull();

    useUi.setState({ focusLine: "RIGHT:5" });
    setActivePanel(first);
    expect(useUi.getState().focusLine).toBeNull();
    expect(second).not.toBe(first);
  });
});

describe("gutter line selection scoping", () => {
  beforeEach(() => resetUi({ path: "a.ts" }));

  it("carries the file it was started in", () => {
    beginLineSelection("a.ts", "RIGHT", 3, false);
    dragLineSelection("a.ts", "RIGHT", 6);
    expect(useUi.getState().lineSelection).toEqual({
      path: "a.ts",
      side: "RIGHT",
      anchor: 3,
      head: 6,
    });
  });

  it("is cleared when the panel selection moves to another file", () => {
    // A range selected in file A must not overlay (or shape comments in)
    // file B after j/k or a file-pane click.
    beginLineSelection("a.ts", "RIGHT", 3, false);
    setActivePanelPath("b.ts");
    expect(useUi.getState().lineSelection).toBeNull();
  });

  it("is cleared when a split opens or the active panel changes", () => {
    const first = useUi.getState().panels.active;
    beginLineSelection("a.ts", "RIGHT", 3, false);
    const second = openSplitPanel("b.ts");
    expect(useUi.getState().lineSelection).toBeNull();

    beginLineSelection("b.ts", "RIGHT", 4, false);
    setActivePanel(first);
    expect(useUi.getState().lineSelection).toBeNull();
    expect(second).not.toBe(first);
  });

  it("a line pressed in another file of the folder leaves an open form where it is", () => {
    const { active } = useUi.getState().panels;
    resetUi({ path: "src/a.ts", dir: "src" });
    const noteForm = { path: "src/a.ts", side: "RIGHT", line: 2 } as const;
    useUi.setState({
      panels: { active, panels: [{ id: active, path: "src/a.ts", dir: "src" }] },
      noteForm,
    });
    beginLineSelection("src/b.ts", "RIGHT", 5, false, active);
    expect(useUi.getState()).toMatchObject({
      panels: { panels: [{ path: "src/a.ts", dir: "src" }] },
      noteForm,
    });
  });

  it("a split of the panel's file does not focus a line pressed in another file", () => {
    const { active } = useUi.getState().panels;
    resetUi({ path: "src/a.ts", dir: "src" });
    useUi.setState({ panels: { active, panels: [{ id: active, path: "src/a.ts", dir: "src" }] } });
    beginLineSelection("src/b.ts", "RIGHT", 5, false, active);
    openSplitPanel("src/a.ts");
    expect(useUi.getState()).toMatchObject({ path: "src/a.ts", focusLine: null });
  });

  it("shift-extends from the focused line only within the same file", () => {
    useUi.setState({ focusLine: "RIGHT:2" });
    beginLineSelection("a.ts", "RIGHT", 5, true);
    expect(useUi.getState().lineSelection).toEqual({
      path: "a.ts",
      side: "RIGHT",
      anchor: 2,
      head: 5,
    });
  });
});

describe("closeFileComposer", () => {
  it("scoped closeFileComposer(path) only closes when matching", () => {
    useUi.setState({ fileComposerPath: "src/a.ts" });
    closeFileComposer("src/b.ts");
    expect(useUi.getState().fileComposerPath).toBe("src/a.ts");

    closeFileComposer("src/a.ts");
    expect(useUi.getState().fileComposerPath).toBeNull();
  });

  it("unscoped closeFileComposer() closes unconditionally", () => {
    useUi.setState({ fileComposerPath: "src/a.ts" });
    closeFileComposer();
    expect(useUi.getState().fileComposerPath).toBeNull();
  });
});

describe("setFileSort", () => {
  beforeEach(() => resetUi());

  it("switching to the other (inactive) mode picks that mode's default direction", () => {
    expect(useUi.getState().fileSort).toBe("path");
    setFileSort("size");
    expect(useUi.getState().fileSort).toBe("size");
    expect(useUi.getState().fileSortDirection).toBe("desc");
    expect(readGlobal().fileSort).toBe("size");
    expect(readGlobal().fileSortDirection).toBe("desc");
  });

  it("clicking the already-active mode toggles its direction instead of switching mode", () => {
    setFileSort("size"); // path -> size, defaults to desc
    setFileSort("size"); // size is already active -> toggles to asc
    expect(useUi.getState().fileSort).toBe("size");
    expect(useUi.getState().fileSortDirection).toBe("asc");
    expect(readGlobal().fileSortDirection).toBe("asc");
    setFileSort("size"); // toggles back to desc
    expect(useUi.getState().fileSortDirection).toBe("desc");
  });

  it("switching back to a mode you left resets to that mode's default direction, not the last-used one", () => {
    setFileSort("path"); // path already active -> toggles to desc
    expect(useUi.getState().fileSortDirection).toBe("desc");
    setFileSort("size"); // switch away
    setFileSort("path"); // switch back -> default asc, not the desc it was left at
    expect(useUi.getState().fileSortDirection).toBe("asc");
  });

  it("boots a saved mode with no saved direction in that mode's own default direction", async () => {
    const state = await bootWith({ fileSort: "size" });
    expect(state.fileSort).toBe("size");
    expect(state.fileSortDirection).toBe("desc");
  });

  it("boots a saved mode AND direction back exactly as they were left", async () => {
    const state = await bootWith({ fileSort: "size", fileSortDirection: "asc" });
    expect(state.fileSort).toBe("size");
    expect(state.fileSortDirection).toBe("asc");
  });

  it("toggling groupByDirectory updates store and persists globally", () => {
    expect(useUi.getState().groupByDirectory).toBe(true);
    setGroupByDirectory(false);
    expect(useUi.getState().groupByDirectory).toBe(false);
    expect(readGlobal().groupByDirectory).toBe(false);
    setGroupByDirectory(true);
    expect(useUi.getState().groupByDirectory).toBe(true);
    expect(readGlobal().groupByDirectory).toBe(true);
  });
});

describe("the tab indicator's watermark (lastSeen/markSeen)", () => {
  beforeEach(() => resetUi({ pr: prA, tabs: [prA, prB] }));

  it("starts with no entry for a tab that was never marked seen", () => {
    expect(useUi.getState().lastSeen[prA.locator]).toBeUndefined();
  });

  it("markSeen advances the in-memory map to exactly the caller-supplied mark", () => {
    // Unlike the old localStorage mirror, markSeen no longer stamps `seenAt`
    // itself — the caller (PrTabs.tsx, refreshPr) supplies it, from the
    // payload it actually displayed, never wall-clock "now".
    markSeen(prA.locator, {
      seenAt: "2026-09-02T12:00:00Z",
      updatedAt: "2026-09-02T11:00:00Z",
      headOid: "abc123",
    });
    expect(useUi.getState().lastSeen[prA.locator]).toEqual({
      seenAt: "2026-09-02T12:00:00Z",
      updatedAt: "2026-09-02T11:00:00Z",
      headOid: "abc123",
    });
  });

  it("marking one tab seen never touches another tab's watermark", () => {
    markSeen(prA.locator, { seenAt: "t0", updatedAt: "t1", headOid: "aaa" });
    expect(useUi.getState().lastSeen[prB.locator]).toBeUndefined();
  });

  it("a later markSeen call for the same tab overwrites (advances) its mark", () => {
    markSeen(prA.locator, { seenAt: "t0", updatedAt: "t1", headOid: "aaa" });
    markSeen(prA.locator, { seenAt: "t0b", updatedAt: "t2", headOid: "bbb" });
    expect(useUi.getState().lastSeen[prA.locator]).toMatchObject({
      updatedAt: "t2",
      headOid: "bbb",
    });
  });

  it("persists every markSeen call via lib/uiState.ts's persistPr (PrUiState.lastSeen), not localStorage", () => {
    markSeen(prA.locator, { seenAt: "t0", updatedAt: "t1", headOid: "aaa" });
    expect(readPr(prA.locator).lastSeen).toEqual({
      seenAt: "t0",
      updatedAt: "t1",
      headOid: "aaa",
    });
    expect(localStorage.getItem("purr.lastSeen")).toBeNull();
  });

  it("round-trips through lib/uiState.ts: a fresh module load restores marks a previous one persisted", async () => {
    vi.resetModules();
    const uiState = await import("./lib/uiState.ts");
    // `initialTabs` (store.ts) only seeds `lastSeen` for tabs it knows about
    // at boot, so the restored tab strip has to include both.
    uiState.persistSession({ tabs: [prA, prB] });
    uiState.persistPr(prA, { lastSeen: { seenAt: "s0", updatedAt: "t1", headOid: "aaa" } });
    uiState.persistPr(prB, { lastSeen: { seenAt: "s0", updatedAt: "t2", headOid: "bbb" } });
    const fresh = await import("./store.ts");
    expect(fresh.useUi.getState().lastSeen[prA.locator]).toMatchObject({
      updatedAt: "t1",
      headOid: "aaa",
    });
    expect(fresh.useUi.getState().lastSeen[prB.locator]).toMatchObject({
      updatedAt: "t2",
      headOid: "bbb",
    });
  });

  it("a tab that was open but has no persisted mark boots with none, not a thrown error", async () => {
    vi.resetModules();
    const uiState = await import("./lib/uiState.ts");
    uiState.persistSession({ tabs: [prA] }); // never persisted a lastSeen for prA
    const fresh = await import("./store.ts");
    expect(fresh.useUi.getState().lastSeen[prA.locator]).toBeUndefined();
  });
});

// The Conversation pane's state rides the durable ui-state store, so a relaunch
// on a new port (see lib/uiState.ts) opens the PR with the pane as it was left.
describe("durable conversation pane", () => {
  beforeEach(() => {
    resetUi({ pr: null, tabs: [], stash: {} });
    // AFTER `resetUi`: moving the active tab writes through the store's own
    // persistence subscription, and these cases own what is (and isn't) saved —
    // src/test/setup.ts seeds the pane closed for everyone else.
    resetUiState();
  });

  it("round-trips a PR's pane state", () => {
    persistPr(prA, { conversationOpen: true });
    openTab(prA);
    expect(useUi.getState().conversationOpen).toBe(true);
  });

  it("a PR with no saved pane state inherits the global default, and a toggle moves it", () => {
    // Nothing saved anywhere: the pane ships open.
    openTab(prA);
    expect(useUi.getState().conversationOpen).toBe(true);
    // The toggle records BOTH: this PR's own value, and the default the next
    // first-time PR inherits.
    toggleConversation();
    expect(readGlobal().conversationDefault).toBe(false);
    openTab(prB);
    expect(useUi.getState().conversationOpen).toBe(false);
    // …and prA kept its own.
    openTab(prA);
    expect(useUi.getState().conversationOpen).toBe(false);
  });
});

// L3's half of the durable state: the per-scope location memory, which has to
// agree with the split layout it was recorded against.
describe("durable scope memory", () => {
  beforeEach(() => {
    resetUi({ pr: null, tabs: [], stash: {} });
    resetUiState();
  });

  const onePanel = {
    dock: null,
    panels: [{ id: "panel-1", path: "a.ts", dir: null }],
    active: "panel-1",
  };

  it("round-trips a PR's remembered locations", () => {
    persistPr(prA, {
      locations: {
        c1oid: { active: "panel-1", panels: { "panel-1": { path: "src/four.ts", dir: null } } },
      },
      layout: onePanel,
    });
    openTab(prA);
    expect(useUi.getState().locations.c1oid).toEqual({
      active: "panel-1",
      panels: { "panel-1": { path: "src/four.ts", dir: null } },
    });
  });

  it("prunes a restored location naming a panel the restored layout no longer has", () => {
    persistPr(prA, {
      locations: {
        c1oid: {
          active: "panel-2",
          panels: {
            "panel-1": { path: "a.ts", dir: null },
            // Saved when a second panel was open; the layout below has one.
            "panel-2": { path: "b.ts", dir: null },
          },
        },
        // Every panel of this entry is gone, so the entry itself goes.
        c2oid: { active: "panel-2", panels: { "panel-2": { path: "b.ts", dir: null } } },
      },
      layout: onePanel,
    });
    openTab(prA);
    const { locations } = useUi.getState();
    expect(Object.keys(locations)).toEqual(["c1oid"]);
    expect(Object.keys(locations.c1oid!.panels)).toEqual(["panel-1"]);
  });

  it("persists the memory a scope switch records for the active tab", () => {
    openTab(prA);
    setActivePanelPath("a.ts");
    const panel = useUi.getState().panels.active;
    useUi.setState({
      locations: { head: { active: panel, panels: { [panel]: { path: "a.ts", dir: null } } } },
    });
    expect(readPr(prA.locator).locations?.head?.panels[panel]?.path).toBe("a.ts");
  });
});

/**
 * `openExclusiveModal`/`toggleExclusiveModal`/`closeActiveModal` — the ONLY
 * writers of `activeModal`/`modalOpener`/`modalOpenerFallback` (see
 * `UiState`'s own doc). Exercised directly against the store, with plain
 * DOM nodes, rather than through a full component render: the fallback
 * chain `closeActiveModal` walks is pure DOM-and-state logic, and the
 * whole point of a unit test here is precise control over which candidate
 * is (or isn't) still attached at close time.
 */
describe("modal exclusivity and focus restore", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("captures the focused element as modalOpener when the first modal opens", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();

    openExclusiveModal("selector");

    expect(useUi.getState().activeModal).toBe("selector");
    expect(useUi.getState().modalOpener).toBe(opener);
  });

  it("a swap keeps the ORIGINAL opener, not the second modal's own trigger", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    openExclusiveModal("selector");

    // The finder's own trigger (say) gains focus as it opens; a swap to
    // Settings must still hand focus back to the FIRST opener, not this one.
    const secondTrigger = document.createElement("button");
    document.body.append(secondTrigger);
    secondTrigger.focus();
    openExclusiveModal("settings");

    expect(useUi.getState().activeModal).toBe("settings");
    expect(useUi.getState().modalOpener).toBe(opener);
  });

  it("toggling the SAME modal closed restores focus and clears both fields", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    openExclusiveModal("selector");
    document.body.focus(); // simulates focus having moved elsewhere while open

    toggleExclusiveModal("selector");

    expect(useUi.getState().activeModal).toBeNull();
    expect(useUi.getState().modalOpener).toBeNull();
    expect(useUi.getState().modalOpenerFallback).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("closeActiveModal is a no-op when nothing is open", () => {
    expect(() => closeActiveModal()).not.toThrow();
    expect(useUi.getState().activeModal).toBeNull();
  });

  /**
   * The plausible finding (whole-batch review): `⌘,` while focus is inside
   * a reviewer popover's `PersonPicker` input blurs it, the popover reads
   * that as "focus left" and closes, unmounting the very node `modalOpener`
   * pointed to — `.focus()` on a detached node is a silent no-op.
   * `modalOpenerFallback` — the nearest ancestor carrying
   * `TOOLTIP_TRIGGER_ATTR`, exactly what `ReviewStatusPill`/`AssigneeStrip`
   * mark their own trigger pill with — is what survives instead.
   */
  it("falls back to the tooltip-trigger-marked ancestor when the opener is detached", () => {
    const pill = document.createElement("span");
    pill.setAttribute(TOOLTIP_TRIGGER_ATTR, "");
    pill.tabIndex = 0;
    document.body.append(pill);
    const popoverInput = document.createElement("input");
    pill.append(popoverInput); // a real DOM descendant, like the real popover
    popoverInput.focus();

    openExclusiveModal("settings");
    expect(useUi.getState().modalOpener).toBe(popoverInput);
    expect(useUi.getState().modalOpenerFallback).toBe(pill);

    // The popover closes as a side effect of Settings opening, unmounting
    // its own content — the pill (its trigger) is untouched.
    popoverInput.remove();
    closeActiveModal();

    expect(document.activeElement).toBe(pill);
  });

  it("falls back to the sessions trigger when the opener recorded no fallback of its own", () => {
    const trigger = document.createElement("button");
    trigger.className = "tb-sessions-trigger";
    document.body.append(trigger);

    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    openExclusiveModal("selector"); // opener has no TOOLTIP_TRIGGER_ATTR ancestor
    opener.remove();

    closeActiveModal();

    expect(document.activeElement).toBe(trigger);
  });

  it("falls back to the first focusable element in #root when nothing else survives", () => {
    const root = document.createElement("div");
    root.id = "root";
    const fallbackButton = document.createElement("button");
    root.append(fallbackButton);
    document.body.append(root);

    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    openExclusiveModal("selector");
    opener.remove();

    closeActiveModal();

    expect(document.activeElement).toBe(fallbackButton);
  });
});

describe("lastReviewRef — transient Return to review target", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [], stash: {}, lastReviewRef: null }));

  it("opening a PR sets lastReviewRef; opening it again preserves it", () => {
    openTab(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);
    openTab(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);
  });

  it("switching to another foreground PR updates lastReviewRef", () => {
    openTab(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);
    openTab(prB);
    expect(useUi.getState().lastReviewRef).toEqual(prB);
  });

  it("navigating to Browse via showLanding keeps lastReviewRef and restores stash on return", () => {
    openTab(prA);
    useUi.setState({ scope: "c1oid", filter: fileFilter("test-filter") });
    showLanding();
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().lastReviewRef).toEqual(prA);
    expect(useUi.getState().tabs).toEqual([prA]);

    // Returning to prA restores stashed state
    openTab(prA);
    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);
    expect(useUi.getState().filter).toEqual(fileFilter("test-filter"));
  });

  it("closing active tab updates lastReviewRef to active neighbor, or null if last tab", () => {
    openTab(prA);
    openTab(prB);
    expect(useUi.getState().lastReviewRef).toEqual(prB);

    closeTab(prB);
    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);

    closeTab(prA);
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().lastReviewRef).toBeNull();
  });

  it("closing remembered PR while browsing clears lastReviewRef to null without substituting another", () => {
    openTab(prA);
    openTab(prB);
    showLanding();
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().lastReviewRef).toEqual(prB);

    // Closing the remembered PR clears the target
    closeTab(prB);
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().lastReviewRef).toBeNull();
    // prA is still in tabs, but not quietly substituted
    expect(useUi.getState().tabs).toEqual([prA]);
  });

  it("closing an unremembered PR while browsing preserves lastReviewRef", () => {
    openTab(prA);
    openTab(prB);
    showLanding();
    expect(useUi.getState().lastReviewRef).toEqual(prB);

    closeTab(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prB);
    expect(useUi.getState().tabs).toEqual([prB]);
  });

  it("background-open and reordering never update lastReviewRef", () => {
    openTab(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);

    openTabBackground(prB);
    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);
    expect(useUi.getState().tabs).toEqual([prA, prB]);

    moveTab(0, 1);
    expect(useUi.getState().lastReviewRef).toEqual(prA);
    expect(useUi.getState().tabs).toEqual([prB, prA]);
  });

  it("lastReviewRef is strictly transient: never written to durable session or global store", () => {
    openTab(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);

    const sessionData = readSession() as Record<string, unknown>;
    expect(sessionData.lastReviewRef).toBeUndefined();
    const globalData = readGlobal() as Record<string, unknown>;
    expect(globalData.lastReviewRef).toBeUndefined();
  });
});

describe("sessionsMenuOpen — transient menu open state", () => {
  beforeEach(() => resetUi({ sessionsMenuOpen: false }));

  it("toggles and sets open state", () => {
    expect(useUi.getState().sessionsMenuOpen).toBe(false);

    toggleSessionsMenu();
    expect(useUi.getState().sessionsMenuOpen).toBe(true);

    toggleSessionsMenu();
    expect(useUi.getState().sessionsMenuOpen).toBe(false);

    setSessionsMenuOpen(true);
    expect(useUi.getState().sessionsMenuOpen).toBe(true);

    setSessionsMenuOpen(false);
    expect(useUi.getState().sessionsMenuOpen).toBe(false);
  });
});

// Thread collapse state rides the durable per-PR store, like the pane above:
// each PR tab keeps its own, across tab switches and relaunches.
describe("durable comment collapse", () => {
  beforeEach(() => {
    resetUi({ pr: null, tabs: [], stash: {} });
    resetUiState();
  });

  it("a tab opens with its PR's saved mode and overrides", () => {
    persistPr(prA, { commentsMode: "collapsed", collapsedThreads: { T1: false } });
    openTab(prA);
    expect(useUi.getState().commentsMode).toBe("collapsed");
    expect(useUi.getState().collapsedThreads).toEqual({ T1: false });
  });

  it("a PR with nothing saved starts open with no overrides", () => {
    openTab(prA);
    expect(useUi.getState().commentsMode).toBe("open");
    expect(useUi.getState().collapsedThreads).toEqual({});
  });

  it("collapsing one thread persists its override", () => {
    openTab(prA);
    setThreadCollapsed("T1", true);
    expect(useUi.getState().collapsedThreads).toEqual({ T1: true });
    expect(readPr(prA.locator).collapsedThreads).toEqual({ T1: true });
  });

  it("a bulk mode change clears every override, and persists both", () => {
    openTab(prA);
    setThreadCollapsed("T1", false);
    setCommentsMode("collapsed");
    expect(useUi.getState().collapsedThreads).toEqual({});
    expect(readPr(prA.locator)).toMatchObject({
      commentsMode: "collapsed",
      collapsedThreads: {},
    });
  });

  it("the toggle flips between open and collapsed, so expanding returns to where a tab starts", () => {
    openTab(prA);
    toggleCommentsCollapsed();
    expect(useUi.getState().commentsMode).toBe("collapsed");
    toggleCommentsCollapsed();
    expect(useUi.getState().commentsMode).toBe("open");
  });

  it("expandThread overrides the mode for that thread only", () => {
    openTab(prA);
    setCommentsMode("collapsed");
    expandThread("T1");
    expect(useUi.getState().collapsedThreads).toEqual({ T1: false });
    expect(useUi.getState().commentsMode).toBe("collapsed");
  });

  it("each tab keeps its own state across a tab switch", () => {
    openTab(prA);
    setCommentsMode("collapsed");
    openTab(prB);
    expect(useUi.getState().commentsMode).toBe("open");
    openTab(prA);
    expect(useUi.getState().commentsMode).toBe("collapsed");
  });
});

describe("lines removed since a review", () => {
  const revealed = { prTab: prA.locator, path: "src/a.ts" };

  it("show until the reader turns them off, which a reload remembers", async () => {
    expect((await bootWith({})).showRemoved).toBe(true);
    expect((await bootWith({ showRemoved: false })).showRemoved).toBe(false);
  });

  it("asked for in one file, show in no other, and turning them on and off ends that", () => {
    const ui = (over: Partial<UiState>): UiState => ({
      ...useUi.getState(),
      showRemoved: false,
      removalsRevealedFor: revealed,
      pr: prA,
      ...over,
    });
    expect(showsRemovals(ui({}), "src/a.ts")).toBe(true);
    expect(showsRemovals(ui({}), "src/b.ts")).toBe(false);
    expect(
      showsRemovals(ui({ removalsRevealedFor: { ...revealed, path: null } }), "src/b.ts"),
    ).toBe(true);
    expect(showsRemovals(ui({ removalsRevealedFor: null }), "src/a.ts")).toBe(false);
    expect(showsRemovals(ui({ removalsRevealedFor: null, showRemoved: true }), "src/b.ts")).toBe(
      true,
    );
    expect(
      showsRemovals(ui({ removalsRevealedFor: { ...revealed, prTab: prB.locator } }), "src/a.ts"),
    ).toBe(false);
  });
});

describe("find state and actions", () => {
  beforeEach(() => {
    resetUi({ pr: prA, tabs: [prA] });
  });

  it("projectFind writes exactly the given projection for that panel and leaves others", () => {
    expect(useUi.getState().find["main"]).toBeUndefined();

    projectFind("main", { open: true, query: "needle", current: null });
    expect(useUi.getState().find["main"]).toEqual({
      open: true,
      query: "needle",
      current: null,
    });

    projectFind("second", { open: false, query: "other", current: null });
    expect(useUi.getState().find["main"]).toEqual({
      open: true,
      query: "needle",
      current: null,
    });
    expect(useUi.getState().find["second"]).toEqual({
      open: false,
      query: "other",
      current: null,
    });
  });

  it("findCurrentStart returns start only for matching cell of open bar", () => {
    projectFind("main", {
      open: true,
      query: "needle",
      current: {
        section: "src/a.ts",
        side: "RIGHT",
        line: 10,
        start: 7,
      },
    });

    const state = useUi.getState();
    // Matching
    expect(findCurrentStart(state, "main", "src/a.ts", "RIGHT", 10)).toBe(7);
    // Line mismatch
    expect(findCurrentStart(state, "main", "src/a.ts", "RIGHT", 11)).toBe(-1);
    // Side mismatch
    expect(findCurrentStart(state, "main", "src/a.ts", "LEFT", 10)).toBe(-1);
    // Section mismatch
    expect(findCurrentStart(state, "main", "src/b.ts", "RIGHT", 10)).toBe(-1);
    // Panel mismatch
    expect(findCurrentStart(state, "other", "src/a.ts", "RIGHT", 10)).toBe(-1);

    // Closed bar
    projectFind("main", { open: false, query: "needle", current: null });
    expect(findCurrentStart(useUi.getState(), "main", "src/a.ts", "RIGHT", 10)).toBe(-1);
  });

  it("openSearchSheet opens search on its prefill, in + Context without remembering it", () => {
    openSearchSheet({ query: "findQuery", path: "src/target.ts" });
    expect(readGlobal().searchMode).toBeUndefined();
    expect(selectSearch(useUi.getState())).toMatchObject({
      open: true,
      query: "findQuery",
      include: "./src/target.ts",
      exclude: "",
      modeOverride: "context",
    });
  });

  it("find starts as {} for each PR tab and is not persisted", () => {
    openTab(prA);
    projectFind("main", { open: true, query: "queryA", current: null });
    expect(useUi.getState().find["main"]).toBeDefined();

    openTab(prB);
    expect(useUi.getState().find).toEqual({});

    openTab(prA);
    expect(useUi.getState().find).toEqual({});

    expect("find" in readPr(prA.locator)).toBe(false);
    expect("find" in readGlobal()).toBe(false);
  });
});
