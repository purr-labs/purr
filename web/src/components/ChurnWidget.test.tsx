import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ChurnPayload } from "@purr/api-types";
import { ChurnWidget, churnTooltipRecipe } from "./ChurnWidget.tsx";

const findWidget = (container: HTMLElement): HTMLElement => {
  const widget = container.querySelector<HTMLElement>("[data-churn-widget]");
  if (!widget) throw new Error("churn widget not found");
  return widget;
};

/** A full DOMRect for the parts a test doesn't care about, overridden by `rect`. */
const domRect = (rect: Partial<DOMRect>): DOMRect => ({
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: 0,
  height: 0,
  x: 0,
  y: 0,
  toJSON: () => ({}),
  ...rect,
});

/**
 * Stubs `getBoundingClientRect` globally, dispatching by CSS selector — the
 * trigger and tooltip elements aren't in hand until after the render/hover
 * that creates them, and the tooltip's own rect is read inside a layout
 * effect that runs synchronously as part of that same hover, too early to
 * grab the node and mock it individually first.
 */
const mockRects = (rects: Record<string, Partial<DOMRect>>): void => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      for (const [selector, rect] of Object.entries(rects)) {
        if (this.matches(selector)) return domRect(rect);
      }
      return domRect({});
    },
  );
};

const setViewport = (width: number, height: number): void => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
};

/** A minimal non-empty `breakdown` — the tooltip/positioning mechanics
 * below are shared verbatim between a folder/commit/PR widget and (before
 * #12) a bare file widget; now that a `breakdown`-less widget renders no
 * tooltip at all (see `ChurnWidget.tsx`), these tests exercise that shared
 * plumbing through a widget that HAS one, same as a real folder/commit/PR
 * call site would. */
const minimalBreakdown: ChurnPayload = {
  handwritten: { additions: 0, deletions: 0 },
  generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
  suffixes: [],
};

describe("ChurnWidget", () => {
  it("shows the +/- totals", () => {
    render(<ChurnWidget additions={12} deletions={4} />);
    expect(screen.getByText("+12")).toBeTruthy();
    expect(screen.getByText("−4")).toBeTruthy();
  });

  it("renders the tooltip on an opaque surface (not transparent)", () => {
    const raw = churnTooltipRecipe.raw();
    expect(raw.background).toBe("bg.raised");
    expect(raw.borderColor).toBe("hairline");
    expect(raw.borderRadius).toBe("md");
    expect(raw.boxShadow).toBe("pop");
  });

  it("with a breakdown, is keyboard-focusable (there's a tooltip to reveal)", () => {
    const { container } = render(
      <ChurnWidget additions={12} deletions={4} breakdown={minimalBreakdown} />,
    );
    expect(findWidget(container).tabIndex).toBe(0);
  });

  it("does not render the tooltip until hovered or focused", () => {
    render(<ChurnWidget additions={12} deletions={4} breakdown={minimalBreakdown} />);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  // #12: a FILE's own widget (no `breakdown` — see `ChurnWidget.tsx`'s prop
  // doc) never had anything useful to add on hover; its always-visible
  // `+a −d` already IS the file's whole churn, so the old fallback tooltip
  // just repeated those same two numbers back. It's gone: no tooltip
  // trigger at all, not even on focus. Folders, commits, and the PR header
  // (below) all pass `breakdown` and keep the rich hover — see
  // `FilePane.test.tsx`'s folder-row test and `CommitRail.test.tsx`.
  it("without a breakdown, renders no tooltip trigger at all — not even on hover/focus", () => {
    const { container } = render(<ChurnWidget additions={3} deletions={1} />);
    const widget = findWidget(container);
    expect(widget.tabIndex).toBe(-1);
    fireEvent.mouseEnter(widget);
    fireEvent.focus(widget);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("without a breakdown, describes itself via aria-label instead of a tooltip", () => {
    const { container } = render(<ChurnWidget additions={3} deletions={1} />);
    const label = findWidget(container).getAttribute("aria-label");
    expect(label).toContain("3 addition");
    expect(label).toContain("1 deletion");
    expect(label).not.toContain("generated");
  });

  it("without a breakdown, folds the generated-file note into the aria-label", () => {
    const { container } = render(<ChurnWidget additions={3000} deletions={5} generated />);
    expect(findWidget(container).getAttribute("aria-label")).toContain("generated file");
  });

  it("with a breakdown, shows the hand-written vs generated split", () => {
    const breakdown: ChurnPayload = {
      handwritten: { additions: 10, deletions: 2 },
      generated: {
        additions: 300,
        deletions: 0,
        totalFiles: 1,
        files: [{ path: "pnpm-lock.yaml", additions: 300, deletions: 0 }],
      },
      suffixes: [],
    };
    const { container } = render(
      <ChurnWidget additions={310} deletions={2} breakdown={breakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("Hand-written");
    expect(tooltip.textContent).toContain("Generated");
    expect(tooltip.textContent).toContain("pnpm-lock.yaml");
  });

  it("caps a breakdown's generated file list at 10 with a +N more line", () => {
    const files = Array.from({ length: 14 }, (_, i) => ({
      path: `gen/file-${i}.min.js`,
      additions: 1,
      deletions: 0,
    }));
    const breakdown: ChurnPayload = {
      handwritten: { additions: 0, deletions: 0 },
      generated: { additions: 14, deletions: 0, totalFiles: 14, files },
      suffixes: [],
    };
    const { container } = render(
      <ChurnWidget additions={14} deletions={0} breakdown={breakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.querySelectorAll("[data-churn-files] li")).toHaveLength(10);
    expect(tooltip.textContent).toContain("+4 more");
  });

  it("dismisses the tooltip on Escape", () => {
    const { container } = render(
      <ChurnWidget additions={1} deletions={0} breakdown={minimalBreakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("gives each instance its own tooltip id, so multiple widgets never collide", () => {
    render(
      <>
        <ChurnWidget additions={1} deletions={0} breakdown={minimalBreakdown} />
        <ChurnWidget additions={2} deletions={0} breakdown={minimalBreakdown} />
      </>,
    );
    const widgets = document.querySelectorAll<HTMLElement>("[data-churn-widget]");
    expect(widgets).toHaveLength(2);
    fireEvent.mouseEnter(widgets[0]!);
    fireEvent.mouseEnter(widgets[1]!);
    const tooltips = screen.getAllByRole("tooltip");
    expect(tooltips).toHaveLength(2);
    expect(tooltips[0]!.id).not.toBe(tooltips[1]!.id);
  });

  it("shows a 'By file type' row per suffix when there are 2+ distinct suffixes", () => {
    const breakdown: ChurnPayload = {
      handwritten: { additions: 15, deletions: 3 },
      generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
      suffixes: [
        { ext: ".ts", files: 2, additions: 12, deletions: 2 },
        { ext: ".md", files: 1, additions: 3, deletions: 1 },
      ],
    };
    const { container } = render(
      <ChurnWidget additions={15} deletions={3} breakdown={breakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("By file type");
    const rows = tooltip.querySelectorAll("[data-churn-suffixes] li");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain(".ts");
    expect(rows[0]?.textContent).toContain("2 files");
    expect(rows[1]?.textContent).toContain(".md");
    expect(rows[1]?.textContent).toContain("1 file");
  });

  it("hides the 'By file type' section when there is only one distinct suffix", () => {
    const breakdown: ChurnPayload = {
      handwritten: { additions: 15, deletions: 3 },
      generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
      suffixes: [{ ext: ".ts", files: 3, additions: 15, deletions: 3 }],
    };
    const { container } = render(
      <ChurnWidget additions={15} deletions={3} breakdown={breakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).not.toContain("By file type");
    expect(tooltip.querySelectorAll("[data-churn-suffixes] li")).toHaveLength(0);
  });

  it("hides the 'By file type' section when there are no suffixes at all", () => {
    const breakdown: ChurnPayload = {
      handwritten: { additions: 15, deletions: 3 },
      generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
      suffixes: [],
    };
    const { container } = render(
      <ChurnWidget additions={15} deletions={3} breakdown={breakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    expect(screen.getByRole("tooltip").textContent).not.toContain("By file type");
  });

  it("reflects the server's capped-plus-'other' rollup as an ordinary row", () => {
    const breakdown: ChurnPayload = {
      handwritten: { additions: 100, deletions: 0 },
      generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
      suffixes: [
        { ext: ".ts", files: 10, additions: 80, deletions: 0 },
        { ext: ".md", files: 2, additions: 15, deletions: 0 },
        { ext: "other", files: 5, additions: 5, deletions: 0 },
      ],
    };
    const { container } = render(
      <ChurnWidget additions={100} deletions={0} breakdown={breakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    const tooltip = screen.getByRole("tooltip");
    const rows = tooltip.querySelectorAll("[data-churn-suffixes] li");
    expect(rows).toHaveLength(3);
    expect(rows[2]?.textContent).toContain("other");
    expect(rows[2]?.textContent).toContain("5 files");
  });

  it("puts the 'By file type' section between the totals and the generated-files list", () => {
    const breakdown: ChurnPayload = {
      handwritten: { additions: 10, deletions: 0 },
      generated: {
        additions: 5,
        deletions: 0,
        totalFiles: 1,
        files: [{ path: "pnpm-lock.yaml", additions: 5, deletions: 0 }],
      },
      suffixes: [
        { ext: ".ts", files: 1, additions: 10, deletions: 0 },
        { ext: ".yaml", files: 1, additions: 5, deletions: 0 },
      ],
    };
    const { container } = render(
      <ChurnWidget additions={15} deletions={0} breakdown={breakdown} />,
    );
    fireEvent.mouseEnter(findWidget(container));
    const tooltip = screen.getByRole("tooltip");
    const byFileTypeIndex = tooltip.textContent?.indexOf("By file type") ?? -1;
    const generatedFilesIndex = tooltip.textContent?.indexOf("Generated files") ?? -1;
    const lockfileIndex = tooltip.textContent?.indexOf("pnpm-lock.yaml") ?? -1;
    expect(byFileTypeIndex).toBeGreaterThan(-1);
    expect(generatedFilesIndex).toBeGreaterThan(byFileTypeIndex);
    expect(lockfileIndex).toBeGreaterThan(generatedFilesIndex);
  });

  describe("fixed positioning (escaping a scrolling ancestor's clip)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("positions the tooltip fixed, below the trigger when there's room", () => {
      setViewport(1200, 800);
      mockRects({
        "[data-churn-widget]": {
          top: 100,
          left: 50,
          bottom: 120,
          right: 150,
          width: 100,
          height: 20,
        },
        "[data-churn-tooltip]": { width: 220, height: 80 },
      });
      const { container } = render(
        <ChurnWidget additions={1} deletions={0} breakdown={minimalBreakdown} />,
      );
      fireEvent.mouseEnter(findWidget(container));
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.style.position).toBe("fixed");
      expect(tooltip.style.top).toBe("120px"); // trigger.bottom
      expect(tooltip.style.left).toBe("50px"); // trigger.left
      expect(tooltip.hasAttribute("data-above")).toBe(false);
    });

    it("flips above the trigger when there's no room below", () => {
      setViewport(1200, 200);
      mockRects({
        "[data-churn-widget]": {
          top: 150,
          left: 50,
          bottom: 170,
          right: 150,
          width: 100,
          height: 20,
        },
        "[data-churn-tooltip]": { width: 220, height: 80 },
      });
      const { container } = render(
        <ChurnWidget additions={1} deletions={0} breakdown={minimalBreakdown} />,
      );
      fireEvent.mouseEnter(findWidget(container));
      const tooltip = screen.getByRole("tooltip");
      // bottom(170) + height(80) = 250 > innerHeight(200) -> flips above.
      expect(tooltip.style.top).toBe("70px"); // trigger.top(150) - height(80)
      expect(tooltip.hasAttribute("data-above")).toBe(true);
    });

    it("clamps left/right into the viewport with a margin", () => {
      setViewport(300, 800);
      mockRects({
        "[data-churn-widget]": {
          top: 100,
          left: 250,
          bottom: 120,
          right: 350,
          width: 100,
          height: 20,
        },
        "[data-churn-tooltip]": { width: 220, height: 80 },
      });
      const { container } = render(
        <ChurnWidget additions={1} deletions={0} breakdown={minimalBreakdown} />,
      );
      fireEvent.mouseEnter(findWidget(container));
      const tooltip = screen.getByRole("tooltip");
      // Naive left (trigger.left = 250) would push the 220-wide tooltip past
      // the 300-wide viewport; clamped to viewportWidth - width - margin.
      expect(tooltip.style.left).toBe("72px"); // 300 - 220 - 8
    });

    it("dismisses on scroll — a fixed tooltip doesn't track its pane scrolling under it", () => {
      const { container } = render(
        <ChurnWidget additions={1} deletions={0} breakdown={minimalBreakdown} />,
      );
      fireEvent.mouseEnter(findWidget(container));
      expect(screen.getByRole("tooltip")).toBeTruthy();
      fireEvent.scroll(window);
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("still dismisses on Escape, one layer only, once fixed-positioned", () => {
      const { container } = render(
        <ChurnWidget additions={1} deletions={0} breakdown={minimalBreakdown} />,
      );
      fireEvent.mouseEnter(findWidget(container));
      expect(screen.getByRole("tooltip")).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("dismisses on window resize — a fixed tooltip's placement is a stale snapshot once the viewport changes", () => {
      const { container } = render(
        <ChurnWidget additions={1} deletions={0} breakdown={minimalBreakdown} />,
      );
      fireEvent.mouseEnter(findWidget(container));
      expect(screen.getByRole("tooltip")).toBeTruthy();
      fireEvent.resize(window);
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("does NOT dismiss when the scroll happens inside the tooltip itself (its generated-files list scrolls)", () => {
      const files = Array.from({ length: 14 }, (_, i) => ({
        path: `gen/file-${i}.min.js`,
        additions: 1,
        deletions: 0,
      }));
      const breakdown: ChurnPayload = {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 14, deletions: 0, totalFiles: 14, files },
        suffixes: [],
      };
      const { container } = render(
        <ChurnWidget additions={14} deletions={0} breakdown={breakdown} />,
      );
      fireEvent.mouseEnter(findWidget(container));
      const tooltip = screen.getByRole("tooltip");
      const filesList = tooltip.querySelector("[data-churn-files]");
      if (!filesList) throw new Error("generated-files list not found");

      // Scrolling the list INSIDE the tooltip must not be mistaken for the
      // trigger's pane scrolling out from under it.
      fireEvent.scroll(filesList);
      expect(screen.getByRole("tooltip")).toBeTruthy();

      // A scroll outside the tooltip (the window, or the file/commit pane)
      // still dismisses it as before.
      fireEvent.scroll(window);
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    describe("repositioning when the tooltip's own content resizes while open", () => {
      /** A minimal ResizeObserver stub — jsdom has none — that hands the
       * test direct control over when the "resize" fires, so it can grow
       * the tooltip mid-hover and assert the placement effect reacted. */
      class FakeResizeObserver {
        static instances: FakeResizeObserver[] = [];
        callback: () => void;
        constructor(callback: () => void) {
          this.callback = callback;
          FakeResizeObserver.instances.push(this);
        }
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }

      afterEach(() => {
        FakeResizeObserver.instances = [];
        vi.unstubAllGlobals();
      });

      it("re-measures on a ResizeObserver callback, moving a flipped-above tooltip UP as it grows instead of freezing", () => {
        vi.stubGlobal("ResizeObserver", FakeResizeObserver);
        setViewport(1200, 300);
        // Trigger sits low enough that a small tooltip already has to flip
        // above it (no room below in a 300px-tall viewport).
        const tooltipSize = { width: 220, height: 50 };
        mockRects({
          "[data-churn-widget]": {
            top: 260,
            left: 50,
            bottom: 280,
            right: 150,
            width: 100,
            height: 20,
          },
        });
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
          function (this: HTMLElement) {
            if (this.matches("[data-churn-widget]")) {
              return domRect({
                top: 260,
                left: 50,
                bottom: 280,
                right: 150,
                width: 100,
                height: 20,
              });
            }
            if (this.matches("[data-churn-tooltip]")) return domRect(tooltipSize);
            return domRect({});
          },
        );

        const { container } = render(
          <ChurnWidget additions={1} deletions={0} breakdown={minimalBreakdown} />,
        );
        fireEvent.mouseEnter(findWidget(container));
        const tooltip = screen.getByRole("tooltip");
        // Flipped above: top = trigger.top(260) - height(50) = 210.
        expect(tooltip.style.top).toBe("210px");
        expect(tooltip.hasAttribute("data-above")).toBe(true);

        // Content grows (e.g. a mid-hover session refresh adds rows) —
        // without a re-measure this would stay at top:210, so the taller
        // tooltip (210 + 150 = 360) would grow DOWNWARD past its old top,
        // right over the trigger (top 260). The fix moves `top` up instead,
        // keeping the tooltip's bottom edge flush with the trigger's top.
        tooltipSize.height = 150;
        expect(FakeResizeObserver.instances).toHaveLength(1);
        act(() => {
          FakeResizeObserver.instances[0]!.callback();
        });

        expect(tooltip.style.top).toBe("110px"); // 260 - 150, moved UP, not frozen at 210
      });
    });
  });

  describe("churn breakdown tooltip markers", () => {
    it("marks plus and minus spans with data-churn-plus and data-churn-minus inside the tooltip", () => {
      const breakdown: ChurnPayload = {
        handwritten: { additions: 10, deletions: 4 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      };
      const { container } = render(
        <ChurnWidget additions={10} deletions={4} breakdown={breakdown} />,
      );
      fireEvent.mouseEnter(findWidget(container));
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.querySelector("[data-churn-plus]")?.textContent).toBe("+10");
      expect(tooltip.querySelector("[data-churn-minus]")?.textContent).toBe("−4");
    });
  });
});
