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
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { switchScope } from "../actions.ts";
import {
  openSplitPanel,
  prTabKey,
  setActivePanelPath,
  toggleConversation,
  useUi,
} from "../store.ts";
import { initialLayout } from "../lib/panels.ts";

/** Mirrors just the slice of `DockviewApi` PrDock's `onReady` closure touches. */
interface FakePanel {
  id: string;
  title: string;
  api: { setActive: () => void; setTitle: (title: string) => void };
}

class FakeDockviewApi {
  private readonly byId = new Map<string, FakePanel>();
  activePanelId: string | undefined;
  groups: unknown[] = [{}];
  private removeHandler: ((panel: FakePanel) => void) | undefined;

  get panels(): FakePanel[] {
    return [...this.byId.values()];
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
    const panel: FakePanel = {
      id: options.id,
      title: options.title,
      api: {
        setActive: () => {
          this.activePanelId = panel.id;
        },
        setTitle: (title) => {
          panel.title = title;
        },
      },
    };
    this.byId.set(panel.id, panel);
    this.activePanelId = panel.id;
    return panel;
  }

  /** Simulates the user clicking a tab's × — mirrors dockview's own removal. */
  userClosesPanel(id: string): void {
    const panel = this.byId.get(id);
    if (!panel) return;
    this.byId.delete(id);
    // Real dockview: `activePanel` isn't cleared before the removal event
    // fires — this is the crux of the bug being regression-tested.
    this.removeHandler?.(panel);
  }

  removePanel(panel: FakePanel): void {
    this.byId.delete(panel.id);
  }

  onDidActivePanelChange(): { dispose: () => void } {
    return { dispose: () => {} };
  }

  onDidRemovePanel(handler: (panel: FakePanel) => void): { dispose: () => void } {
    this.removeHandler = handler;
    return { dispose: () => {} };
  }

  onDidLayoutChange(): { dispose: () => void } {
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

vi.mock("dockview-react", () => ({
  DockviewReact: ({
    onReady,
  }: {
    onReady: (event: { api: FakeDockviewApi }) => void;
  }): ReactNode => {
    latestApi ??= new FakeDockviewApi();
    onReady({ api: latestApi });
    return null;
  },
}));

// Imported after the mock so PrDock picks up the faked `dockview-react`.
const { PrDock } = await import("./PrDock.tsx");

const prKey = prTabKey({ owner: "octo", repo: "purr", number: 7 });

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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 7 }, panels: layout, booted: true });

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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 7 }, panels: layout, booted: true });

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

describe("PrDock panel titles across scope changes (bug #10)", () => {
  const ref = { owner: "octo", repo: "purr", number: 7 };

  const mount = async (): Promise<FakeDockviewApi> => {
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    const layout = initialLayout("src/widget.ts");
    resetUi({ pr: ref, panels: layout, path: "src/widget.ts", booted: true });
    render(<PrDock prKey={prKey} />);
    await waitFor(() => expect(latestApi).toBeDefined());
    return latestApi!;
  };

  afterEach(() => queryClient.clear());

  it("never titles a panel with the path-less fallback, whichever scope is selected", async () => {
    const api = await mount();
    expect(titles(api)).toEqual(["widget.ts"]);
    for (const scope of ["c1oid", "head", "c1oid"]) {
      act(() => switchScope(scope));
      expect(useUi.getState().scope).toBe(scope);
      expect(useUi.getState().path).not.toBeNull();
      expect(titles(api)).toEqual(["widget.ts"]);
      expect(titles(api)).not.toContain("Select a file");
    }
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
