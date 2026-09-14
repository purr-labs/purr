import { describe, expect, it } from "vitest";

import {
  activatePanel,
  activePanelDir,
  activePanelPath,
  closePanel,
  initialLayout,
  newPanelId,
  claimPanelId,
  openBlobSplit,
  openSplit,
  setActiveLocation,
  setActivePath,
} from "./panels.ts";

describe("panel layout", () => {
  it("starts as a single active panel", () => {
    const layout = initialLayout("a.ts");
    expect(layout.panels).toHaveLength(1);
    expect(layout.active).toBe(layout.panels[0]!.id);
    expect(activePanelPath(layout)).toBe("a.ts");
  });

  it("setActivePath repoints only the active panel", () => {
    let layout = openSplit(initialLayout("a.ts"), "b.ts");
    layout = setActivePath(layout, "c.ts");
    expect(layout.panels.map((panel) => panel.path)).toEqual(["a.ts", "c.ts"]);
    expect(activePanelPath(layout)).toBe("c.ts");
  });

  it("openSplit inserts after the active panel and activates the new one", () => {
    const base = openSplit(initialLayout("a.ts"), "b.ts");
    // Activate the first panel, then split from it: new panel lands in between.
    const first = base.panels[0]!.id;
    const layout = openSplit(activatePanel(base, first), "c.ts");
    expect(layout.panels.map((panel) => panel.path)).toEqual(["a.ts", "c.ts", "b.ts"]);
    expect(activePanelPath(layout)).toBe("c.ts");
  });

  it("activatePanel ignores unknown ids and is a no-op when already active", () => {
    const layout = initialLayout("a.ts");
    expect(activatePanel(layout, "nope")).toBe(layout);
    expect(activatePanel(layout, layout.active)).toBe(layout);
  });

  it("closing the active panel activates its right neighbor, else the left", () => {
    let layout = openSplit(openSplit(initialLayout("a.ts"), "b.ts"), "c.ts");
    const [a, b, c] = layout.panels.map((panel) => panel.id);
    layout = activatePanel(layout, b!);
    layout = closePanel(layout, b!);
    expect(layout.active).toBe(c);
    layout = activatePanel(layout, c!);
    layout = closePanel(layout, c!);
    expect(layout.active).toBe(a);
  });

  it("closing an inactive panel keeps the active one", () => {
    const layout = openSplit(initialLayout("a.ts"), "b.ts");
    const closed = closePanel(layout, layout.panels[0]!.id);
    expect(closed.active).toBe(layout.active);
    expect(activePanelPath(closed)).toBe("b.ts");
  });

  it("never goes below one panel: closing the last leaves a fresh empty one", () => {
    const layout = initialLayout("a.ts");
    const closed = closePanel(layout, layout.active);
    expect(closed.panels).toHaveLength(1);
    expect(activePanelPath(closed)).toBeNull();
    expect(closed.panels[0]!.id).not.toBe(layout.active);
  });

  it("closePanel with an unknown id is a no-op", () => {
    const layout = initialLayout("a.ts");
    expect(closePanel(layout, "nope")).toBe(layout);
  });

  it("panels start in single-file view (no folder-view root)", () => {
    const layout = openSplit(initialLayout("a.ts"), "b.ts");
    expect(layout.panels.every((panel) => panel.dir === null)).toBe(true);
    expect(activePanelDir(layout)).toBeNull();
  });

  it("setActiveLocation points the active panel at a folder view, and only it", () => {
    let layout = openSplit(initialLayout("a.ts"), "b.ts");
    layout = setActiveLocation(layout, "src/b.ts", "src");
    expect(activePanelPath(layout)).toBe("src/b.ts");
    expect(activePanelDir(layout)).toBe("src");
    expect(layout.panels[0]!.dir).toBeNull();
  });

  it("setActivePath drops back to single-file view (dir cleared)", () => {
    let layout = setActiveLocation(initialLayout("a.ts"), "src/a.ts", "src");
    layout = setActivePath(layout, "src/a.ts");
    expect(activePanelDir(layout)).toBeNull();
  });

  it("claimPanelId pushes new ids past restored ones", () => {
    claimPanelId("panel-9000");
    expect(newPanelId()).toBe("panel-9001");
    // Non-matching ids are ignored.
    claimPanelId("weird-id");
    expect(newPanelId()).toBe("panel-9002");
  });

  it("openBlobSplit adds a pinned blob panel and activates it", () => {
    const base = initialLayout("a.ts");
    const layout = openBlobSplit(base, "src/widget.ts", "abc1234", 42);
    expect(layout.panels).toHaveLength(2);
    const blob = layout.panels[1]!;
    expect(blob.kind).toBe("blob");
    expect(blob.path).toBe("src/widget.ts");
    expect(blob.rev).toBe("abc1234");
    expect(blob.line).toBe(42);
    expect(blob.pinned).toBe(true);
    expect(layout.active).toBe(blob.id);
  });

  it("openBlobSplit focuses and updates line on an existing blob panel with the same path and rev", () => {
    const base = initialLayout("a.ts");
    const layout1 = openBlobSplit(base, "src/widget.ts", "abc1234", 10);
    const layout2 = openBlobSplit(layout1, "src/widget.ts", "abc1234", 25);
    expect(layout2.panels).toHaveLength(2);
    expect(layout2.panels[1]!.line).toBe(25);
    expect(layout2.active).toBe(layout1.panels[1]!.id);
  });
});
