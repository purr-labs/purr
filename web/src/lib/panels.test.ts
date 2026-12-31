import { describe, expect, it, vi } from "vitest";

import {
  activatePanel,
  activePanelDir,
  activePanelPath,
  activePanelStop,
  captureContextAnchors,
  closePanel,
  initialLayout,
  isSameStopRef,
  leaveStops,
  newPanelId,
  claimPanelId,
  openBlobSplit,
  openSplit,
  setActiveLocation,
  setActivePath,
  setSection,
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

const twoSectionDoc = (): { container: HTMLElement } => {
  const container = document.createElement("div");
  vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 500));
  // Two files, each with a RIGHT:5 row. The first is scrolled far above the
  // viewport; the second sits inside it.
  const place = (path: string, top: number): void => {
    const section = document.createElement("section");
    section.setAttribute("data-section-path", path);
    vi.spyOn(section, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top, 800, 400));
    const table = document.createElement("table");
    const tbody = document.createElement("tbody");
    const tr = document.createElement("tr");
    tr.setAttribute("data-right-key", "RIGHT:5");
    vi.spyOn(tr, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top + 20, 800, 20));
    const td = document.createElement("td");
    td.setAttribute("data-line-key", "RIGHT:5");
    vi.spyOn(td, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top + 20, 800, 20));
    tr.appendChild(td);
    tbody.appendChild(tr);
    table.appendChild(tbody);
    section.appendChild(table);
    container.appendChild(section);
  };
  place("first/far-above.ts", -4000);
  place("second/in-view.ts", 100);
  return { container };
};

describe("captureContextAnchors", () => {
  it("captures visible anchors efficiently on large files using binary search", () => {
    const container = document.createElement("div");
    const table = document.createElement("table");
    const tbody = document.createElement("tbody");
    table.appendChild(tbody);
    container.appendChild(table);

    const rowCount = 3000;
    const rowHeight = 20;
    const containerTop = 0;
    const containerHeight = 500;
    const scrollTop = 1000; // lines 50-75 visible

    vi.spyOn(container, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, containerTop, 800, containerHeight),
    );

    let getBoundingClientRectCalls = 0;
    for (let i = 0; i < rowCount; i++) {
      const tr = document.createElement("tr");
      tr.setAttribute("data-right-key", `RIGHT:${i}`);
      const top = i * rowHeight - scrollTop;
      vi.spyOn(tr, "getBoundingClientRect").mockImplementation(() => {
        getBoundingClientRectCalls++;
        return new DOMRect(0, top, 800, rowHeight);
      });
      tbody.appendChild(tr);
    }

    const captured = captureContextAnchors(container, null);

    // Anchors should contain only visible rows (~25 rows)
    expect(captured.anchors.length).toBeGreaterThanOrEqual(20);
    expect(captured.anchors.length).toBeLessThanOrEqual(30);
    expect(captured.anchors[0]?.key).toBe("RIGHT:50");

    // In a 3k row table, getBoundingClientRect should be called ~40-60 times, NOT 3,000 times!
    expect(getBoundingClientRectCalls).toBeLessThan(100);
  });

  /**
   * A folder document holds many files, and a `"SIDE:line"` key is not unique
   * across them — essentially every file has a line 5. Resolving the focused
   * line without saying WHICH file it belongs to found whichever section came
   * first in the document, which was the wrong file and usually scrolled out of
   * view. The damage was twofold: `focusedInView` came back false, so
   * `alignTargetInView` skipped its "hold the focused line exactly where it is"
   * rule and fell back to merely preserving the topmost visible row; and
   * `focusedSectionPath` named the wrong file, which the fallback branch would
   * then scroll to. Clicking a line and widening the context threw the reader
   * thousands of pixels off the line they had just clicked.
   */
  /**
   * `alignTargetInView` takes the first anchor it can resolve, so anchor ORDER
   * decides what "keep my place" means. A row straddling the top edge is a poor
   * choice: it is half cut off, and in a folder document it usually belongs to
   * the PREVIOUS file. Holding it is geometrically correct and visually wrong —
   * measured on a wrap toggle, the straddling anchor was held at -13px exactly
   * while the first readable line of the file the reader was on moved 81px,
   * because the content between them re-wrapped.
   */
  it("orders fully visible rows ahead of one straddling the viewport top", () => {
    const container = document.createElement("div");
    const table = document.createElement("table");
    const tbody = document.createElement("tbody");
    table.appendChild(tbody);
    container.appendChild(table);
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 500));

    // First row straddles the top edge; the rest are fully inside.
    const tops = [-13, 7, 27, 47];
    tops.forEach((top, i) => {
      const tr = document.createElement("tr");
      tr.setAttribute("data-right-key", `RIGHT:${i + 1}`);
      vi.spyOn(tr, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top, 800, 20));
      tbody.appendChild(tr);
    });

    const captured = captureContextAnchors(container, null);
    expect(captured.anchors[0]?.key, "first fully visible row leads").toBe("RIGHT:2");
    expect(captured.anchors[0]?.offsetTop).toBe(7);
    // The straddling row is still available, just last — it is the only
    // anchor left when nothing is fully visible.
    expect(captured.anchors.map((a) => a.key)).toEqual([
      "RIGHT:2",
      "RIGHT:3",
      "RIGHT:4",
      "RIGHT:1",
    ]);
  });

  it("resolves the focused line inside its OWN section, not the first matching one", () => {
    const { container } = twoSectionDoc();
    const captured = captureContextAnchors(container, "RIGHT:5", "second/in-view.ts");
    expect(captured.focusedSectionPath).toBe("second/in-view.ts");
    expect(captured.focusedInView).toBe(true);
    expect(captured.focusedOffsetTop).toBe(120);
  });

  it("without a focus section path, the same key resolves to the first section", () => {
    // Documents the pre-fix behaviour that the single-file pane still relies on:
    // with only one file on screen there is no ambiguity to resolve.
    const { container } = twoSectionDoc();
    const captured = captureContextAnchors(container, "RIGHT:5", null);
    expect(captured.focusedSectionPath).toBe("first/far-above.ts");
    expect(captured.focusedInView).toBe(false);
  });

  it("reports the focus out of view when its own section is scrolled away", () => {
    const { container } = twoSectionDoc();
    const captured = captureContextAnchors(container, "RIGHT:5", "first/far-above.ts");
    expect(captured.focusedSectionPath).toBe("first/far-above.ts");
    expect(captured.focusedInView).toBe(false);
  });
});

/**
 * A table of rows at the given tops (all 20px tall unless a height is given).
 * `comment` rows carry thread cards (id → [top, height]) and no line key.
 */
type RowSpec =
  | { key: string; top: number; height?: number }
  | { comment: Record<string, [number, number]>; top: number; height: number };

const rowsDoc = (rows: RowSpec[]): HTMLElement => {
  const container = document.createElement("div");
  vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 500));
  const table = document.createElement("table");
  const tbody = document.createElement("tbody");
  table.appendChild(tbody);
  container.appendChild(table);
  for (const spec of rows) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    tr.appendChild(td);
    vi.spyOn(tr, "getBoundingClientRect").mockReturnValue(
      new DOMRect(
        0,
        spec.top,
        800,
        "height" in spec && spec.height !== undefined ? spec.height : 20,
      ),
    );
    if ("key" in spec) {
      tr.setAttribute("data-right-key", spec.key);
    } else {
      tr.className = "comment-row";
      for (const [id, [top, height]] of Object.entries(spec.comment)) {
        const card = document.createElement("div");
        card.setAttribute("data-thread-id", id);
        vi.spyOn(card, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top, 400, height));
        td.appendChild(card);
      }
    }
    tbody.appendChild(tr);
  }
  return container;
};

describe("captureContextAnchors: the thread the reader is in", () => {
  it("records a card straddling the viewport top, at its own offset", () => {
    const container = rowsDoc([
      { key: "RIGHT:1", top: -120 },
      { comment: { T1: [-90, 380] }, top: -100, height: 400 },
      { key: "RIGHT:2", top: 300 },
    ]);
    expect(captureContextAnchors(container, null).thread).toEqual({
      id: "T1",
      sectionPath: null,
      offsetTop: -90,
    });
  });

  it("records a card that is the first thing fully in view, past a straddling code row", () => {
    const container = rowsDoc([
      { key: "RIGHT:1", top: -10 },
      { comment: { T1: [20, 200] }, top: 10, height: 220 },
      { key: "RIGHT:2", top: 230 },
    ]);
    expect(captureContextAnchors(container, null).thread?.id).toBe("T1");
  });

  it("records nothing when a code row is fully in view above the first card", () => {
    const container = rowsDoc([
      { key: "RIGHT:1", top: 0 },
      { comment: { T1: [30, 200] }, top: 20, height: 220 },
    ]);
    expect(captureContextAnchors(container, null).thread).toBeUndefined();
  });

  it("picks the first card still reaching into the viewport (split halves stack apart)", () => {
    const container = rowsDoc([
      { comment: { LEFT_T: [-100, 60], RIGHT_T: [-100, 300] }, top: -110, height: 320 },
      { key: "RIGHT:2", top: 210 },
    ]);
    expect(captureContextAnchors(container, null).thread?.id).toBe("RIGHT_T");
  });

  it("records nothing for a comment row with no thread cards (a composer)", () => {
    const container = rowsDoc([
      { comment: {}, top: -50, height: 200 },
      { key: "RIGHT:2", top: 150 },
    ]);
    expect(captureContextAnchors(container, null).thread).toBeUndefined();
  });
});

describe("a stop of a walkthrough", () => {
  const ONE = { walk: "c1", id: "one" };
  const layout = openSplit(setActiveLocation(initialLayout("a.ts"), "a.ts", "", ONE), "b.ts");
  const [first] = layout.panels;

  it("is one panel's, and goes when the panel shows a file or a folder", () => {
    const at = activatePanel(layout, first!.id);
    expect(activePanelStop(layout)).toBeNull();
    expect(activePanelStop(at)).toBe("one");
    expect(activePanelStop(setActiveLocation(at, "a.ts", "src"))).toBeNull();
    expect(activePanelStop(setActivePath(at, "c.ts"))).toBeNull();
  });

  it("stays while another of its files becomes the current one", () => {
    const next = setSection(layout, first!.id, "c.ts");
    expect(next.panels[0]).toMatchObject({ path: "c.ts", dir: "", stop: ONE });
    expect(setSection(next, first!.id, "c.ts")).toBe(next);
    expect(setSection(layout, layout.active, "c.ts")).toBe(layout);
  });

  it("is not that of another walkthrough with the same name", () => {
    const at = activatePanel(layout, first!.id);
    expect(isSameStopRef(at.panels[0]!.stop, { ...ONE })).toBe(true);
    expect(isSameStopRef(at.panels[0]!.stop, { ...ONE, walk: "c2" })).toBe(false);
    expect(setActiveLocation(at, "c.ts", "", { ...ONE }).panels[0]!.stop).toBe(ONE);
    const other = { ...ONE, walk: "c2" };
    expect(setActiveLocation(at, "a.ts", "", other).panels[0]!.stop).toBe(other);
  });

  it("is left in every panel for the file it is at", () => {
    const left = leaveStops(layout);
    expect(left.panels.map(({ path, dir, stop }) => [path, dir, stop])).toEqual([
      ["a.ts", null, undefined],
      ["b.ts", null, undefined],
    ]);
    expect(leaveStops(left)).toBe(left);
  });
});
