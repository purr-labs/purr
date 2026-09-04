import { beforeEach, describe, expect, it } from "vitest";
import type { PrRefPayload } from "@purr/api-types";

import { resetUi } from "./test/fixtures.tsx";
import {
  closePanelById,
  closeTab,
  openSplitPanel,
  openTab,
  prTabKey,
  setActivePanel,
  setActivePanelPath,
  showLanding,
  useUi,
} from "./store.ts";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
const prB: PrRefPayload = { owner: "octo", repo: "widgets", number: 3 };

describe("PR tabs", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: null, tabs: [], stash: {} });
  });

  it("opening a PR adds a tab; opening it again is deduplicated", () => {
    openTab(prA);
    openTab(prA);
    expect(useUi.getState().tabs).toEqual([prA]);
    expect(useUi.getState().pr).toEqual(prA);
  });

  it("preserves each tab's UI state across switches", () => {
    openTab(prA);
    useUi.setState({ scope: "c1oid", filter: "widget" });
    setActivePanelPath("src/widget.ts");

    openTab(prB);
    // B starts fresh.
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().path).toBeNull();
    expect(useUi.getState().filter).toBe("");
    setActivePanelPath("README.md");

    openTab(prA);
    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().filter).toBe("widget");

    openTab(prB);
    expect(useUi.getState().path).toBe("README.md");
  });

  it("closing a tab drops its state", () => {
    openTab(prA);
    setActivePanelPath("src/widget.ts");
    openTab(prB);
    closeTab(prA);
    expect(useUi.getState().tabs).toEqual([prB]);
    openTab(prA);
    // Reopened fresh, not restored.
    expect(useUi.getState().path).toBeNull();
    expect(useUi.getState().scope).toBe("head");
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
    localStorage.setItem(
      `purr.layout.${prTabKey(prA)}`,
      JSON.stringify({
        dock: null,
        panels: [
          { id: "panel-1", path: "a.ts" },
          { id: "panel-2", path: "b.ts" },
        ],
        active: "panel-2",
      }),
    );
    openTab(prA);
    const { panels, path } = useUi.getState();
    expect(panels.panels.map((panel) => panel.path)).toEqual(["a.ts", "b.ts"]);
    expect(panels.active).toBe("panel-2");
    expect(path).toBe("b.ts");
  });

  it("ignores a corrupt saved layout", () => {
    localStorage.setItem(`purr.layout.${prTabKey(prA)}`, "{not json");
    openTab(prA);
    expect(useUi.getState().panels.panels).toHaveLength(1);
    expect(useUi.getState().path).toBeNull();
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

  it("resets line focus and composer when the panel selection changes", () => {
    const first = useUi.getState().panels.active;
    useUi.setState({ focusLine: "RIGHT:3", composer: { side: "RIGHT", line: 3 } });
    const second = openSplitPanel("b.ts");
    expect(useUi.getState().focusLine).toBeNull();
    expect(useUi.getState().composer).toBeNull();

    useUi.setState({ focusLine: "RIGHT:5" });
    setActivePanel(first);
    expect(useUi.getState().focusLine).toBeNull();
    expect(second).not.toBe(first);
  });
});
