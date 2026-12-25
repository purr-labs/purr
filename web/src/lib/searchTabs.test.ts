import { beforeEach, describe, expect, it } from "vitest";
import type { CommitDetailPayload, CommitRefPayload } from "@purr/api-types";

import {
  closeCommitSession,
  jumpToSearchResult,
  openBlame,
  openCommitSession,
  selectCommitParent,
  stepToCommit,
} from "../actions.ts";
import {
  closeSearch,
  closeTab,
  closeTabsInGroup,
  openFindUses,
  openSearch,
  openSearchSheet,
  openTab,
  setSearchMode,
  showLanding,
  toggleSearch,
  updateSearch,
  useUi,
} from "../store.ts";
import { repoCommitDetailKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { emptyChurn, fixtureRef, makeSearchResult, resetUi, testRef } from "../test/fixtures.tsx";
import { prReadScope } from "./prRef.ts";
import {
  searchTabKey,
  selectSearch,
  selectSearchMode,
  selectSearchOpen,
  type SearchTab,
} from "./searchTabs.ts";
import { readGlobal } from "./uiState.ts";

const prA = fixtureRef;
const prB = testRef(42);

const search = (): SearchTab | null => selectSearch(useUi.getState());
const isOpen = (): boolean => selectSearchOpen(useUi.getState());
const mode = (): string => selectSearchMode(useUi.getState());
const nonce = (): number => useUi.getState().searchFocusNonce;
const keys = (): string[] => Object.keys(useUi.getState().searches);

const openCommit = (oid: string, extra: Pick<CommitRefPayload, "parent"> = {}): void =>
  openCommitSession("octo/purr", oid, "src/a.ts", extra);

const commitDetail = (oid: string, parents: string[]): CommitDetailPayload => ({
  owner: "octo",
  repo: "purr",
  oid,
  short: oid,
  subject: "commit",
  body: "",
  author: "a",
  authorTime: "2026-11-01T00:00:00Z",
  parents,
  parent: parents[0] ?? null,
  files: [],
  churn: emptyChurn,
});

beforeEach(() => resetUi({ pr: prA, scope: "head", path: null, dir: null, searchMode: "diff" }));

describe("a tab's search", () => {
  it("is its own: another tab's leaves it as it was, and coming back takes no focus", () => {
    openSearch();
    updateSearch({ query: "in A" });

    openTab(prB);
    expect(isOpen()).toBe(false);
    expect(search()?.query ?? "").toBe("");
    openSearch();
    updateSearch({ query: "in B" });
    closeSearch();

    const before = nonce();
    openTab(prA);
    expect(search()).toMatchObject({ open: true, query: "in A" });
    openTab(prB);
    expect(search()).toMatchObject({ open: false, query: "in B" });
    expect(nonce()).toBe(before);
  });

  it("is keyed by the PR's locator or the commit tab's id, and the landing page has none", () => {
    expect(searchTabKey(useUi.getState())).toBe(prA.locator);
    openCommit("c1");
    expect(searchTabKey(useUi.getState())).toBe(`commit:${useUi.getState().activeCommit!.tab}`);
    showLanding();
    expect(searchTabKey(useUi.getState())).toBeNull();
    openSearch();
    toggleSearch();
    updateSearch({ query: "x" });
    expect(useUi.getState().searches).toEqual({});
  });

  it("goes when its PR tab closes, active or not", () => {
    openSearch();
    openTab(prB);
    openSearch();
    closeTab(prA);
    expect(keys()).toEqual([prB.locator]);
    closeTab(prB);
    expect(keys()).toEqual([]);
  });

  it("goes when its tab group closes, and the others stay", () => {
    const prC = testRef(43);
    for (const pr of [prA, prB, prC]) {
      openTab(pr);
      openSearch();
    }
    useUi.setState({
      tabGroups: [{ id: "g", name: "g", color: "blue", keys: [prA.locator, prB.locator] }],
    });
    closeTabsInGroup("g");
    expect(keys()).toEqual([prC.locator]);
  });

  it("goes when its commit tab closes, and the PR's stays", () => {
    openSearch();
    openCommit("c1");
    openSearch();
    expect(keys()).toHaveLength(2);
    closeCommitSession(useUi.getState().activeCommit!);
    expect(keys()).toEqual([prA.locator]);
  });

  it("keeps its query and drops its selection when a commit tab moves to another commit or parent", () => {
    openCommit("c1");
    openSearch();
    updateSearch({ query: "needle", selected: "r1" });
    const first = search()!.target;

    stepToCommit("c2", "src/b.ts");
    const second = search()!.target;
    expect(search()).toMatchObject({
      open: true,
      query: "needle",
      path: "src/a.ts",
      selected: null,
    });
    expect(second).not.toBe(first);

    updateSearch({ selected: "r2" });
    selectCommitParent("p2");
    expect(search()).toMatchObject({ query: "needle", selected: null });
    expect(search()!.target).not.toBe(second);
  });

  it("follows a commit tab taken again without naming its first parent, keeping its selection", () => {
    queryClient.setQueryData(
      repoCommitDetailKey(prReadScope(prA), "octo/purr", "c1", "p1"),
      commitDetail("c1", ["p1"]),
    );
    openCommit("c1", { parent: "p1" });
    openSearch();
    updateSearch({ selected: "r1" });
    const { tab } = useUi.getState().activeCommit!;

    openCommit("c1");
    expect(useUi.getState().activeCommit!.tab).toBe(tab);
    expect(search()).toMatchObject({ target: "c1^", selected: "r1" });
  });

  it("another tab's commit moving leaves it alone", () => {
    openSearch();
    updateSearch({ query: "in the PR", selected: "r1" });
    const before = search();
    openCommit("c1");
    stepToCommit("c2", undefined);
    expect(useUi.getState().searches[prA.locator]).toBe(before);
  });
});

describe("opening and closing", () => {
  it("openSearch on an open search only asks for focus; toggleSearch closes it", () => {
    openSearch();
    const { searches } = useUi.getState();
    const before = nonce();
    openSearch();
    expect(useUi.getState().searches).toBe(searches);
    expect(nonce()).toBe(before + 1);
    toggleSearch();
    expect(isOpen()).toBe(false);
    toggleSearch();
    expect(isOpen()).toBe(true);
  });

  it("the first open takes the view's revision and folder; later ones keep them", () => {
    useUi.setState({ scope: "c1oid", path: null, dir: "src/app" });
    openSearch();
    expect(search()).toMatchObject({ scope: "c1oid", path: "src/app/", target: null });
    closeSearch();
    useUi.setState({ scope: "head", path: "lib/b.ts", dir: null });
    openSearch();
    expect(search()).toMatchObject({ scope: "c1oid", path: "src/app/" });
  });

  it("in a commit tab the first open takes the commit's file, not the PR's", () => {
    useUi.setState({ path: "src/pr.ts" });
    openCommit("c1", { parent: "p1" });
    openSearch();
    expect(search()).toMatchObject({ path: "src/a.ts", target: "c1^p1" });
  });

  it("stays open when a result or Blame opens", () => {
    openSearch();
    jumpToSearchResult(makeSearchResult({ path: "src/widget.ts", line: 4 }), {
      scope: "head",
      revs: { left: "l", right: "r" },
    });
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(isOpen()).toBe(true);
    openBlame("src/widget.ts", "RIGHT", 4);
    expect(useUi.getState().blamePanelOpen).toBe(true);
    expect(isOpen()).toBe(true);
  });
});

describe("a prefill", () => {
  it("replaces the query and path together, over the view's revision", () => {
    openSearch();
    updateSearch({ query: "old", path: "lib/", scope: "c1oid", selected: "r1" });
    openSearch({ query: "new", path: null, mode: "repo" });
    expect(search()).toMatchObject({ query: "new", path: null, scope: "head", selected: null });
  });

  it("sets this tab's mode without remembering it, until the reader picks one", () => {
    setSearchMode("diff");
    openSearchSheet({ query: "needle", path: "src/a.ts" });
    expect(mode()).toBe("context");
    openFindUses("report");
    expect(mode()).toBe("repo");
    expect(readGlobal().searchMode).toBe("diff");

    closeSearch();
    openTab(prB);
    openSearch();
    expect(mode()).toBe("diff");
    openTab(prA);
    openSearch();
    expect(mode()).toBe("repo");

    setSearchMode("context");
    expect(search()?.modeOverride).toBeNull();
    expect(mode()).toBe("context");
    expect(readGlobal().searchMode).toBe("context");
  });
});
