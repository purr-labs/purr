// Regression test for closing the PR's only (or last-remaining) split panel:
// see PrDock.tsx's `reconcile` for the mechanism. Dockview fires
// `onDidRemovePanel` synchronously as part of removing a panel; at that
// instant `api.activePanel` can still name the panel just being removed.
// `reconcile` runs synchronously off that event (via the store subscription
// triggered by `closePanelById`) and used to hand that stale id straight to
// `addPanel`'s `referencePanel`, which dockview rejects because the panel no
// longer exists — throwing and aborting the reconcile before the store's
// fresh replacement panel is ever added to dockview. The bug report: "close
// a file tab, then subsequent opens don't work until a hard refresh."
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type { SessionPayload } from "@purr/api-types";

import {
  emptyChurn,
  fixtureRef,
  makeFile,
  makeLastReview,
  makeSession,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { EMPTY_FILE_FILTER, fileFilter } from "../lib/files.ts";
import { queryClient } from "../queryClient.ts";
import { openFolderView, switchScope } from "../actions.ts";
import { openSplitPanel, setActivePanelPath, toggleConversation, useUi } from "../store.ts";
import { initialLayout } from "../lib/panels.ts";
import { readPr } from "../lib/uiState.ts";
import { iconText } from "../test/iconText.ts";

/** Mirrors just the slice of `DockviewApi` PrDock's `onReady` closure touches. */
interface FakePanel {
  id: string;
  title: string;
  readonly group: FakeGroup;
  api: { setActive: () => void; setTitle: (title: string) => void };
}

interface FakeGroup {
  id: string;
  panels: FakePanel[];
  activePanel: FakePanel | undefined;
  api: { setActive: () => void };
  model: {
    header: { hidden: boolean };
  };
}

class FakeDockviewApi {
  private readonly byId = new Map<string, FakePanel>();
  private readonly groupList: FakeGroup[] = [];
  private readonly panelToGroup = new Map<string, FakeGroup>();
  activePanelId: string | undefined;
  private nextGroupId = 1;
  private readonly addPanelListeners: Array<() => void> = [];
  private readonly addGroupListeners: Array<() => void> = [];
  private readonly removeGroupListeners: Array<() => void> = [];
  private readonly layoutChangeListeners: Array<() => void> = [];
  private removeHandler: ((panel: FakePanel) => void) | undefined;

  get groups(): FakeGroup[] {
    return this.groupList;
  }

  get panels(): FakePanel[] {
    return [...this.byId.values()];
  }

  get totalPanels(): number {
    return this.byId.size;
  }

  get activePanel(): { id: string } | undefined {
    // Deliberately NOT derived from `byId`: real dockview's `activePanel`
    // still names the panel mid-removal, even though `getPanel` for that same
    // id already returns undefined — that gap is exactly what the bug (and
    // this regression test) hinges on. PrDock only ever reads `.id` off it.
    return this.activePanelId ? { id: this.activePanelId } : undefined;
  }

  getPanel(id: string): FakePanel | undefined {
    return this.byId.get(id);
  }

  addPanel(options: {
    id: string;
    title: string;
    position?: { referencePanel: string };
  }): FakePanel {
    // Real dockview: adding relative to a panel it doesn't have throws.
    if (options.position && !this.byId.has(options.position.referencePanel)) {
      throw new Error(
        `dockview: referencePanel '${options.position.referencePanel}' does not exist`,
      );
    }
    const groups = this.panelToGroup;
    const panel: FakePanel = {
      id: options.id,
      title: options.title,
      get group(): FakeGroup {
        return groups.get(panel.id)!;
      },
      api: {
        setActive: () => {
          this.activePanelId = panel.id;
          panel.group.activePanel = panel;
        },
        setTitle: (title) => {
          panel.title = title;
        },
      },
    };
    this.byId.set(panel.id, panel);
    this.activePanelId = panel.id;

    if (options.position || this.groupList.length === 0) {
      const group: FakeGroup = {
        id: `group-${this.nextGroupId++}`,
        panels: [panel],
        activePanel: panel,
        api: {
          setActive: () => {
            this.activePanelId = group.activePanel?.id;
          },
        },
        model: { header: { hidden: false } },
      };
      this.groupList.push(group);
      this.panelToGroup.set(panel.id, group);
      this.addGroupListeners.forEach((fn) => fn());
    } else {
      const targetGroup = this.groupList[0]!;
      targetGroup.panels.push(panel);
      targetGroup.activePanel = panel;
      this.panelToGroup.set(panel.id, targetGroup);
    }

    this.addPanelListeners.forEach((fn) => fn());
    this.layoutChangeListeners.forEach((fn) => fn());
    return panel;
  }

  /** Simulates the user clicking a tab's × — mirrors dockview's own removal. */
  userClosesPanel(id: string): void {
    const panel = this.byId.get(id);
    if (!panel) return;
    this.removeInternal(panel);
    // Real dockview: `activePanel` isn't cleared before the removal event
    // fires — this is the crux of the bug being regression-tested.
    this.removeHandler?.(panel);
  }

  removePanel(panel: FakePanel): void {
    this.removeInternal(panel);
  }

  private removeInternal(panel: FakePanel): void {
    this.byId.delete(panel.id);
    const group = this.panelToGroup.get(panel.id);
    if (group) {
      group.panels = group.panels.filter((p) => p.id !== panel.id);
      if (group.activePanel === panel) group.activePanel = group.panels.at(-1);
      this.panelToGroup.delete(panel.id);
      if (group.panels.length === 0) {
        const index = this.groupList.indexOf(group);
        if (index !== -1) {
          this.groupList.splice(index, 1);
          this.removeGroupListeners.forEach((fn) => fn());
        }
      }
    }
    this.layoutChangeListeners.forEach((fn) => fn());
  }

  onDidActivePanelChange(): { dispose: () => void } {
    return { dispose: () => {} };
  }

  onDidRemovePanel(handler: (panel: FakePanel) => void): { dispose: () => void } {
    this.removeHandler = handler;
    return { dispose: () => {} };
  }

  onDidAddPanel(handler: () => void): { dispose: () => void } {
    this.addPanelListeners.push(handler);
    return { dispose: () => {} };
  }

  onDidAddGroup(handler: () => void): { dispose: () => void } {
    this.addGroupListeners.push(handler);
    return { dispose: () => {} };
  }

  onDidRemoveGroup(handler: () => void): { dispose: () => void } {
    this.removeGroupListeners.push(handler);
    return { dispose: () => {} };
  }

  onDidLayoutChange(handler: () => void): { dispose: () => void } {
    this.layoutChangeListeners.push(handler);
    return { dispose: () => {} };
  }

  toJSON(): Record<string, never> {
    return {};
  }

  fromJSON(): void {
    throw new Error("not seeded from a saved layout in this test");
  }
}

let latestApi: FakeDockviewApi | undefined;

// Announced from an effect, once per instance, as dockview-react does: never during render.
vi.mock("dockview-react", async () => {
  const { useEffect } = await import("react");
  return {
    DockviewReact: ({
      onReady,
    }: {
      onReady: (event: { api: FakeDockviewApi }) => void;
    }): ReactNode => {
      useEffect(() => {
        latestApi ??= new FakeDockviewApi();
        onReady({ api: latestApi });
      }, [onReady]);
      return null;
    },
  };
});

// Imported after the mock so PrDock picks up the faked `dockview-react`.
const { PrDock, PrDockTab } = await import("./PrDock.tsx");
type PrDockTabApi = import("./PrDock.tsx").PrDockTabApi;

const prKey = fixtureRef.locator;

afterEach(() => {
  cleanup();
  latestApi = undefined;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("PrDock reconciliation after closing the last panel", () => {
  it("re-adds a replacement panel instead of throwing on a stale activePanel reference", async () => {
    const layout = initialLayout("a.ts");
    const onlyPanelId = layout.panels[0]!.id;
    resetUi({ pr: fixtureRef, panels: layout, booted: true });

    render(<PrDock prKey={prKey} />);
    await waitFor(() => expect(latestApi).toBeDefined());
    const api = latestApi!;
    expect(api.getPanel(onlyPanelId)).toBeDefined();

    // The user closes the only panel via its tab's ×. Dockview removes it
    // and fires `onDidRemovePanel`; PrDock's handler closes it in the store,
    // which (per `closePanel`) mints a brand-new empty panel so a PR view
    // never has zero panels — and that store change synchronously triggers
    // `reconcile`, still nested inside dockview's removal callback, while
    // `api.activePanel` still names the panel just deleted.
    expect(() => api.userClosesPanel(onlyPanelId)).not.toThrow();

    const freshId = useUi.getState().panels.active;
    expect(freshId).not.toBe(onlyPanelId);
    // The replacement panel must actually have been added to dockview — this
    // is exactly what failed before the fix: `reconcile`'s `addPanel` threw
    // (stale `referencePanel`), leaving dockview with zero panels while the
    // store believed one existed.
    expect(api.getPanel(freshId)).toBeDefined();
    expect(api.panels).toHaveLength(1);
  });

  it("keeps working for further opens after the last-panel close", async () => {
    const layout = initialLayout("a.ts");
    const onlyPanelId = layout.panels[0]!.id;
    resetUi({ pr: fixtureRef, panels: layout, booted: true });

    render(<PrDock prKey={prKey} />);
    await waitFor(() => expect(latestApi).toBeDefined());
    const api = latestApi!;

    api.userClosesPanel(onlyPanelId);
    const freshId = useUi.getState().panels.active;

    // Selecting a file afterwards ("subsequent opens") must land in the
    // panel dockview actually has, not one it silently dropped.
    expect(() => setActivePanelPath("b.ts")).not.toThrow();
    expect(useUi.getState().panels.active).toBe(freshId);
    expect(api.getPanel(freshId)?.title).toBe("b.ts");

    // Closing again (e.g. a second last-panel close in the same session)
    // must not regress either — same stale-reference hazard on repeat.
    expect(() => api.userClosesPanel(freshId)).not.toThrow();
    const secondFreshId = useUi.getState().panels.active;
    expect(api.getPanel(secondFreshId)).toBeDefined();
  });
});

// Bug #10, at its root. `panelTitle`'s path-less fallback read "No file", and
// the old Conversation SCOPE reached it every time: selecting it nulled every
// panel's path, so `reconcile` retitled the active tab "No file" while the
// conversation rendered underneath — and inactive splits kept their old file
// titles while ALSO showing the conversation. With the Conversation a pane,
// no scope selection nulls a path, so no scope selection can produce a
// path-less title.
const titles = (api: FakeDockviewApi): string[] => api.panels.map((panel) => panel.title);

/** A commit with a HEX oid: `parseSinceScope`/`parseRangeScope` recognise only
 * those, and a scope they can't parse isn't a fetched scope at all. */
const hexCommit = (oid: string, path: string) => ({
  oid,
  short: oid,
  author: "octocat",
  date: "2026-08-30",
  subject: `commit ${oid}`,
  body: "",
  files: [makeFile(path)],
  reviewedCount: 0,
  fileCount: 1,
  mode: "shown" as const,
  checks: null,
  left: "parent",
  baseline: "exact" as const,
  resolution: "fixture-exact",
  churn: emptyChurn,
});

/**
 * A session whose scopes hold DIFFERENT files, so a retitle is observable:
 * head has three, the two commits one each, and the `since:` scope covers
 * everything after the reviewed commit.
 */
const titleSession = (): SessionPayload =>
  makeSession({
    headFiles: [makeFile("src/widget.ts"), makeFile("src/other.ts"), makeFile("README.md")],
    commits: [
      {
        oid: "c1oid",
        short: "c1oid00",
        author: "octocat",
        date: "2026-08-30",
        subject: "widget",
        body: "",
        files: [makeFile("src/widget.ts")],
        reviewedCount: 0,
        fileCount: 1,
        mode: "shown" as const,
        checks: null,
        left: "parent",
        baseline: "exact" as const,
        resolution: "fixture-exact",
        churn: emptyChurn,
      },
      {
        oid: "c2oid",
        short: "c2oid00",
        author: "octocat",
        date: "2026-08-30",
        subject: "other",
        body: "",
        files: [makeFile("src/other.ts")],
        reviewedCount: 0,
        fileCount: 1,
        mode: "shown" as const,
        checks: null,
        left: "parent",
        baseline: "exact" as const,
        resolution: "fixture-exact",
        churn: emptyChurn,
      },
    ],
    lastReview: makeLastReview({ reviewedOid: "c1oid" }),
  });

describe("PrDock panel titles across scope changes (bug #10)", () => {
  const ref = fixtureRef;

  const mount = async (session: SessionPayload = makeSession()): Promise<FakeDockviewApi> => {
    seedSession(queryClient, fixtureRef, session);
    const layout = initialLayout("src/widget.ts");
    resetUi({ pr: ref, panels: layout, path: "src/widget.ts", booted: true });
    render(<PrDock prKey={prKey} />);
    await waitFor(() => expect(latestApi).toBeDefined());
    return latestApi!;
  };

  afterEach(() => queryClient.clear());

  it("retitles the tab to the file each scope actually resolves to", async () => {
    const api = await mount(titleSession());
    expect(titles(api)).toEqual(["widget.ts"]);

    // c2oid has only src/other.ts, so the panel (and its tab) must follow.
    act(() => switchScope("c2oid"));
    expect(useUi.getState().path).toBe("src/other.ts");
    expect(titles(api)).toEqual(["other.ts"]);

    // Back to head, which has src/other.ts too: the panel stays on it.
    act(() => switchScope("head"));
    expect(titles(api)).toEqual(["other.ts"]);

    // c1oid holds only src/widget.ts.
    act(() => switchScope("c1oid"));
    expect(titles(api)).toEqual(["widget.ts"]);
  });

  it("titles the tab for a `since:` scope and a range, not the path-less fallback", async () => {
    const api = await mount({
      ...makeSession({
        headFiles: [makeFile("src/widget.ts"), makeFile("src/other.ts"), makeFile("README.md")],
        commits: [hexCommit("aaaa11", "src/widget.ts"), hexCommit("bbbb22", "src/other.ts")],
        lastReview: makeLastReview({ reviewedOid: "aaaa11" }),
      }),
      // Both fetched scopes' views, so their file lists resolve at once.
      ranges: {
        "since:aaaa11": {
          from: "aaaa11",
          to: "head",
          files: [makeFile("src/other.ts")],
          churn: emptyChurn,
        },
        "aaaa11..bbbb22": {
          from: "aaaa11",
          to: "bbbb22",
          files: [makeFile("README.md")],
          churn: emptyChurn,
        },
      },
    } as SessionPayload);

    act(() => switchScope("since:aaaa11"));
    expect(titles(api)).toEqual(["other.ts"]);
    act(() => switchScope("aaaa11..bbbb22"));
    expect(titles(api)).toEqual(["README.md"]);
  });

  it("titles a folder-view panel with its folder, and the root with 'All files'", async () => {
    const api = await mount(titleSession());
    act(() => openFolderView("src"));
    expect(titles(api)).toEqual(["src"]);
    act(() => openFolderView(""));
    expect(titles(api)).toEqual(["All files"]);
  });

  it("falls back to 'Select a file' only when the scope really shows none", async () => {
    const api = await mount(titleSession());
    // A filter nothing matches is the one honest way to a path-less panel.
    act(() => {
      useUi.setState({ filter: fileFilter("no-such-file") });
      switchScope("c2oid");
    });
    expect(useUi.getState().path).toBeNull();
    expect(titles(api)).toEqual(["Select a file"]);

    // …and it recovers the moment a file is visible again.
    act(() => {
      useUi.setState({ filter: EMPTY_FILE_FILTER });
      switchScope("head");
    });
    expect(titles(api)).toEqual(["widget.ts"]);
  });

  it("toggling the Conversation pane leaves every tab title (and file) untouched", async () => {
    const api = await mount();
    act(() => {
      openSplitPanel("README.md");
    });
    expect(titles(api)).toEqual(["widget.ts", "README.md"]);
    const before = titles(api);

    act(() => toggleConversation());
    expect(useUi.getState().conversationOpen).toBe(true);
    expect(titles(api)).toEqual(before);
    expect(useUi.getState().path).toBe("README.md");

    act(() => toggleConversation());
    expect(useUi.getState().conversationOpen).toBe(false);
    expect(titles(api)).toEqual(before);
    expect(useUi.getState().path).toBe("README.md");
  });
});

describe("PrDock lone-panel header visibility", () => {
  it("hides header for lone panel, shows on second", async () => {
    const layout = initialLayout("a.ts");
    resetUi({ pr: fixtureRef, panels: layout, booted: true });

    render(<PrDock prKey={prKey} />);
    await waitFor(() => expect(latestApi).toBeDefined());
    const api = latestApi!;

    // 1 panel initially -> header is hidden
    expect(api.panels).toHaveLength(1);
    expect(api.groups[0]!.model.header.hidden).toBe(true);

    // Add a second panel -> header is shown for both groups in split
    act(() => {
      openSplitPanel("b.ts");
    });
    expect(api.panels).toHaveLength(2);
    expect(api.groups).toHaveLength(2);
    expect(api.groups[0]!.model.header.hidden).toBe(false);
    expect(api.groups[1]!.model.header.hidden).toBe(false);

    // Close the second panel -> lone panel again, group collapses, header is hidden
    const secondPanelId = useUi.getState().panels.panels[1]!.id;
    act(() => {
      api.userClosesPanel(secondPanelId);
    });
    expect(api.panels).toHaveLength(1);
    expect(api.groups).toHaveLength(1);
    expect(api.groups[0]!.model.header.hidden).toBe(true);
  });

  it("closing the last panel of a split group collapses the group and persists layout", async () => {
    vi.useFakeTimers();
    try {
      const layout = initialLayout("a.ts");
      resetUi({ pr: fixtureRef, panels: layout, booted: true });

      render(<PrDock prKey={prKey} />);
      const api = latestApi!;
      expect(api).toBeDefined();

      act(() => {
        openSplitPanel("b.ts");
      });
      expect(api.groups).toHaveLength(2);

      // Close the split panel: last panel of group 2
      const splitPanelId = useUi.getState().panels.panels[1]!.id;
      act(() => {
        api.userClosesPanel(splitPanelId);
      });

      // Group 2 collapsed
      expect(api.groups).toHaveLength(1);
      expect(api.panels).toHaveLength(1);

      // Advance timers to trigger debounced persistence
      act(() => {
        vi.advanceTimersByTime(300);
      });

      const saved = readPr(prKey).layout;
      expect(saved?.panels).toHaveLength(1);
      expect(saved?.panels[0]?.id).toBe(layout.panels[0]!.id);
    } finally {
      vi.useRealTimers();
    }
  });
});

interface MockTabApi extends PrDockTabApi {
  setTitle: (title: string) => void;
  setIsActive: (active: boolean) => void;
}

const createMockPanelApi = (overrides?: {
  title?: string;
  isActive?: boolean;
  close?: () => void;
  setActive?: () => void;
}): MockTabApi => {
  let title = overrides?.title ?? "file.ts";
  let isActive = overrides?.isActive ?? true;
  const titleListeners: Array<(event: { title: string }) => void> = [];
  const activeListeners: Array<(event: { isActive: boolean }) => void> = [];
  const closeFn = overrides?.close ?? vi.fn();
  const setActiveFn = overrides?.setActive ?? vi.fn();

  return {
    get title() {
      return title;
    },
    get isActive() {
      return isActive;
    },
    close: closeFn,
    setActive: setActiveFn,
    onDidTitleChange: (handler: (event: { title: string }) => void) => {
      titleListeners.push(handler);
      return { dispose: () => {} };
    },
    onDidActiveChange: (handler: (event: { isActive: boolean }) => void) => {
      activeListeners.push(handler);
      return { dispose: () => {} };
    },
    setTitle: (newTitle: string) => {
      title = newTitle;
      titleListeners.forEach((fn) => fn({ title: newTitle }));
    },
    setIsActive: (active: boolean) => {
      isActive = active;
      activeListeners.forEach((fn) => fn({ isActive: active }));
    },
  };
};

const renderTab = (mockApi: PrDockTabApi) => {
  return render(<PrDockTab api={mockApi} />);
};

describe("PrDockTab component", () => {
  it("renders the title and a working X close button with accessible label", () => {
    const api = createMockPanelApi({ title: "widget.ts", isActive: true });
    renderTab(api);

    expect(screen.getByText("widget.ts")).toBeDefined();
    const closeButton = screen.getByRole("button", { name: "Close widget.ts" });
    expect(closeButton).toBeDefined();
    expect(iconText(closeButton)).toBe("[x]");
  });

  it("closes the panel when the × button is clicked with the mouse", () => {
    const api = createMockPanelApi({ title: "widget.ts" });
    renderTab(api);

    const closeButton = screen.getByRole("button", { name: "Close widget.ts" });
    fireEvent.click(closeButton);
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it("closes the panel via keyboard (Enter and Space on the close button)", () => {
    const api = createMockPanelApi({ title: "widget.ts" });
    renderTab(api);

    const closeButton = screen.getByRole("button", { name: "Close widget.ts" });

    fireEvent.keyDown(closeButton, { key: "Enter" });
    expect(api.close).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(closeButton, { key: " " });
    expect(api.close).toHaveBeenCalledTimes(2);
  });

  it("activates the panel on tab click or Enter/Space keypress", () => {
    const api = createMockPanelApi({ title: "widget.ts", isActive: false });
    renderTab(api);

    const tab = screen.getByRole("tab");
    fireEvent.click(tab);
    expect(api.setActive).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(tab, { key: "Enter" });
    expect(api.setActive).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(tab, { key: " " });
    expect(api.setActive).toHaveBeenCalledTimes(3);
  });

  it("updates title and active state dynamically from api events", () => {
    const api = createMockPanelApi({ title: "first.ts", isActive: false });
    renderTab(api);

    expect(screen.getByText("first.ts")).toBeDefined();
    const tab = screen.getByRole("tab");
    expect(tab.getAttribute("data-active")).toBeNull();

    act(() => {
      api.setTitle("renamed.ts");
      api.setIsActive(true);
    });

    expect(screen.getByText("renamed.ts")).toBeDefined();
    expect(tab.getAttribute("data-active")).toBe("true");
  });
});
