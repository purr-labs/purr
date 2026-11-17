import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";

import { Tooltip } from "./Tooltip.tsx";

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

/**
 * Pins whether a focused element shows a focus ring. jsdom guesses
 * `:focus-visible` from the events earlier tests happened to dispatch, so a
 * test about focus modality says which one it means.
 */
const stubFocusRing = (visible: boolean): void => {
  vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (
    this: HTMLElement,
    selector: string,
  ) {
    // The spy sits on HTMLElement; Element still holds the real `matches`.
    if (selector !== ":focus-visible") return Element.prototype.matches.call(this, selector);
    return visible && Element.prototype.matches.call(this, ":focus");
  });
};

// Mirrors FilePane.tsx's file row: an outer Tooltip on the row's own <li>
// (hover-only — an <li> isn't natively focusable) wrapping a second, inner
// Tooltip on a nested <span> (the comment-count badge).
const NestedHoverCase = (): ReactNode => (
  <Tooltip content="Row path">
    <li>
      Row
      <Tooltip content="Badge hint">
        <span>Badge</span>
      </Tooltip>
    </li>
  </Tooltip>
);

// Mirrors a PR tab (#13): an outer trigger (its own tooltip — the full
// title) wrapping a nested trigger at its right edge (the tab's own `×`,
// itself its own tooltip) — exactly the shape the report's "moving the
// mouse right and down" describes leaving through.
const TabWithCloseButton = (): ReactNode => (
  <Tooltip content="my-tab.ts — long/owner/repo#42">
    <div tabIndex={0} data-testid="tab">
      Tab
      <Tooltip content="Close tab">
        <button aria-label="Close">×</button>
      </Tooltip>
    </div>
  </Tooltip>
);

// A minimal trigger for the `onOpenChange` transition tests below —
// module-scoped per this file's own convention for shared test fixtures
// (`NestedHoverCase`/`TabWithCloseButton` above).
const OpenChangeHarness = ({
  onOpenChange,
}: {
  onOpenChange: (open: boolean) => void;
}): ReactNode => (
  <Tooltip content="Hint" onOpenChange={onOpenChange} hoverDelayMs={0}>
    <button>Trigger</button>
  </Tooltip>
);

/** Same idea, for the `suppressed` suite — that prop is what each case
 * rerenders to flip suppression on and off mid-life. */
const SuppressedHarness = ({ suppressed }: { suppressed: boolean }): ReactNode => (
  <Tooltip content="Hint" suppressed={suppressed}>
    <button type="button">Trigger</button>
  </Tooltip>
);

describe("Tooltip", () => {
  afterEach(() => vi.restoreAllMocks());

  it("does not render until hovered or focused", () => {
    render(
      <Tooltip content="Hint">
        <button>Trigger</button>
      </Tooltip>,
    );
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("removes the native title attribute path — the trigger never carries `title` itself", () => {
    render(
      <Tooltip content="Hint">
        <button>Trigger</button>
      </Tooltip>,
    );
    expect(screen.getByRole("button").hasAttribute("title")).toBe(false);
  });

  // A tooltip that outlives the click on its own trigger goes on to eat the next
  // Escape: the shared dismiss stack peels the topmost layer, and that is the
  // tooltip — which is how "Escape didn't close the inbox after I clicked Jump to
  // diff" happened (see App.part*.test.tsx for that end of it).
  describe("a pointer activation dismisses the tip", () => {
    it("closes on pointerdown, the first half of a real mouse click", () => {
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      const trigger = screen.getByRole("button");
      fireEvent.mouseEnter(trigger);
      fireEvent.focus(trigger);
      expect(screen.getByRole("tooltip")).toBeTruthy();

      fireEvent.pointerDown(trigger, { pointerType: "mouse" });
      fireEvent.click(trigger);
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("KEEPS the tip for a keyboard activation, which leaves the trigger focused", () => {
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      const trigger = screen.getByRole("button");
      fireEvent.focus(trigger);
      expect(screen.getByRole("tooltip")).toBeTruthy();
      // Enter/Space fire `click` with no pointerdown; a focused trigger must
      // still describe itself (WCAG 1.4.13).
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.click(trigger);
      expect(screen.getByRole("tooltip")).toBeTruthy();
    });

    it("does not swallow the trigger's own pointerdown handler", () => {
      const onPointerDown = vi.fn();
      render(
        <Tooltip content="Hint">
          <button onPointerDown={onPointerDown}>Trigger</button>
        </Tooltip>,
      );
      const trigger = screen.getByRole("button");
      fireEvent.mouseEnter(trigger);
      fireEvent.pointerDown(trigger, { pointerType: "mouse" });
      expect(onPointerDown).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
  });

  describe("hover-intent delay", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("does not open immediately on hover — waits out the intent delay first", () => {
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      fireEvent.mouseEnter(screen.getByRole("button"));
      expect(screen.queryByRole("tooltip")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(399);
      });
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("opens once the ~400ms intent delay elapses", () => {
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      fireEvent.mouseEnter(screen.getByRole("button"));
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.getByRole("tooltip").textContent).toBe("Hint");
    });

    it("cancels the pending open if the pointer leaves before the delay elapses", () => {
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      const button = screen.getByRole("button");
      fireEvent.mouseEnter(button);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      fireEvent.mouseLeave(button);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
  });

  it("focus opens instantly, no intent delay", () => {
    render(
      <Tooltip content="Hint">
        <button>Trigger</button>
      </Tooltip>,
    );
    fireEvent.focus(screen.getByRole("button"));
    expect(screen.getByRole("tooltip").textContent).toBe("Hint");
  });

  // A popover picked with the mouse hands focus back to its trigger, with no
  // focus ring. Opening the trigger's tip on that focus left it up (focus
  // exempts it from pointer-away dismissal) over the blob pane's header,
  // swallowing clicks on its Blame button. jsdom matches `:focus-visible`
  // for any focus, so the pointer modality is stubbed.
  it("focus without a focus ring (a click, a popover's returned focus) does not open it", () => {
    stubFocusRing(false);
    render(
      <Tooltip content="Hint">
        <button>Trigger</button>
      </Tooltip>,
    );
    act(() => screen.getByRole("button").focus());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keyboard focus (with a focus ring) opens it", () => {
    stubFocusRing(true);
    render(
      <Tooltip content="Hint">
        <button>Trigger</button>
      </Tooltip>,
    );
    act(() => screen.getByRole("button").focus());
    expect(screen.getByRole("tooltip").textContent).toBe("Hint");
  });

  it("does not render or open when content is null, undefined, or empty", () => {
    const { rerender } = render(
      <Tooltip content={undefined}>
        <button>Trigger</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button");
    fireEvent.mouseEnter(button);
    fireEvent.focus(button);
    expect(screen.queryByRole("tooltip")).toBeNull();

    rerender(
      <Tooltip content="">
        <button>Trigger</button>
      </Tooltip>,
    );
    fireEvent.mouseEnter(button);
    fireEvent.focus(button);
    expect(screen.queryByRole("tooltip")).toBeNull();

    rerender(
      <Tooltip content={null}>
        <button>Trigger</button>
      </Tooltip>,
    );
    fireEvent.mouseEnter(button);
    fireEvent.focus(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("blur closes it", () => {
    render(
      <Tooltip content="Hint">
        <button>Trigger</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button");
    fireEvent.focus(button);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.blur(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("associates the trigger with the tooltip via aria-describedby while open", () => {
    render(
      <Tooltip content="Hint">
        <button>Trigger</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button");
    expect(button.getAttribute("aria-describedby")).toBeNull();
    fireEvent.focus(button);
    const tooltip = screen.getByRole("tooltip");
    expect(button.getAttribute("aria-describedby")).toBe(tooltip.id);
  });

  it("dismisses on Escape, one layer only", () => {
    render(
      <Tooltip content="Hint">
        <button>Trigger</button>
      </Tooltip>,
    );
    fireEvent.focus(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("Escape does not steal focus from an unrelated textarea when the tooltip was only HOVER-opened, never focused (R1, adversarial review)", () => {
    // R1: `closeAndRefocusTrigger` used to call `.focus()` on the trigger
    // UNCONDITIONALLY on Escape. A hover-opened tooltip (mouse resting over
    // its trigger, never clicked or tabbed to) becomes the topmost
    // dismissible the instant it opens — pressing Escape for a completely
    // unrelated reason (cancelling out of typing in a textarea elsewhere on
    // the page) then yanked focus off that textarea and onto the trigger.
    render(
      <Tooltip content="Hint" hoverDelayMs={0}>
        <button>Trigger</button>
      </Tooltip>,
    );
    const trigger = screen.getByRole("button");

    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    act(() => {
      textarea.focus();
    });
    expect(document.activeElement).toBe(textarea);

    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    expect(document.activeElement).toBe(textarea);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(document.activeElement).toBe(textarea);
    textarea.remove();
  });

  it("preserves the trigger's own handlers alongside the tooltip's own", () => {
    const onClick = vi.fn();
    render(
      <Tooltip content="Hint">
        <button onClick={onClick}>Trigger</button>
      </Tooltip>,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("accepts a ReactNode for structured content, not just a plain string", () => {
    render(
      <Tooltip
        content={
          <>
            <strong>Bold</strong> hint
          </>
        }
      >
        <button>Trigger</button>
      </Tooltip>,
    );
    fireEvent.focus(screen.getByRole("button"));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.querySelector("strong")?.textContent).toBe("Bold");
    expect(tooltip.textContent).toBe("Bold hint");
  });

  describe("nested tooltips — topmost trigger wins", () => {
    it("hovering from the row into a nested trigger closes the row's own tooltip, not both at once", () => {
      vi.useFakeTimers();
      try {
        render(<NestedHoverCase />);
        const row = screen.getByText("Row");
        const badge = screen.getByText("Badge");

        fireEvent.mouseEnter(row);
        act(() => {
          vi.advanceTimersByTime(400);
        });
        expect(screen.getByRole("tooltip").textContent).toBe("Row path");

        // The pointer never left the row's own bounds (the badge is nested
        // inside it) — no mouseleave fires on the row — so without the
        // ancestor-closing mechanic this would just add a second tooltip.
        fireEvent.mouseEnter(badge);
        act(() => {
          vi.advanceTimersByTime(400);
        });
        const tooltips = screen.getAllByRole("tooltip");
        expect(tooltips).toHaveLength(1);
        expect(tooltips[0]?.textContent).toBe("Badge hint");
      } finally {
        vi.useRealTimers();
      }
    });

    it("ignores a bubbled focus event whose real target is a more deeply nested trigger", () => {
      // Both explicitly opted into the tab order (an ordinary <div>/<span>
      // wouldn't be) so this exercises the ACTUAL focus-bubbling race: React
      // implements `onFocus` over the bubbling native `focusin`, so
      // focusing the inner trigger fires the outer's `onFocus` too, in the
      // same synchronous dispatch, with no intent delay to race against.
      render(
        <Tooltip content="Outer hint">
          <div tabIndex={0}>
            Outer
            <Tooltip content="Inner hint">
              <span tabIndex={0}>Inner</span>
            </Tooltip>
          </div>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByText("Inner"), { bubbles: true });
      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]?.textContent).toBe("Inner hint");
    });

    it("the outer tooltip still opens normally on its own hover/focus, unaffected by the nesting machinery", () => {
      vi.useFakeTimers();
      try {
        render(<NestedHoverCase />);
        fireEvent.mouseEnter(screen.getByText("Row"));
        act(() => {
          vi.advanceTimersByTime(400);
        });
        expect(screen.getByRole("tooltip").textContent).toBe("Row path");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("disabled triggers", () => {
    it("wraps a disabled child in a span so its tooltip is still reachable — disabled elements fire no events of their own", () => {
      vi.useFakeTimers();
      try {
        render(
          <Tooltip content="Why disabled">
            <button disabled>Can't click</button>
          </Tooltip>,
        );
        const wrap = document.querySelector("[data-tooltip-disabled-wrap]");
        expect(wrap).toBeTruthy();
        expect(screen.getByRole("button", { name: "Can't click" }).hasAttribute("disabled")).toBe(
          true,
        );
        fireEvent.mouseEnter(wrap!);
        act(() => {
          vi.advanceTimersByTime(400);
        });
        expect(screen.getByRole("tooltip").textContent).toBe("Why disabled");
        fireEvent.mouseLeave(wrap!);
        expect(screen.queryByRole("tooltip")).toBeNull();
        // Focus opens it instantly too, same as any other trigger.
        fireEvent.focus(wrap!);
        expect(screen.getByRole("tooltip").textContent).toBe("Why disabled");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("tabIndex is opt-in, not forced onto every trigger", () => {
    it("does not add tabIndex or focus wiring to a non-natively-focusable child (e.g. a <span> or <li>)", () => {
      vi.useFakeTimers();
      try {
        render(
          <Tooltip content="Hint">
            <span>Decorative</span>
          </Tooltip>,
        );
        const span = screen.getByText("Decorative");
        expect(span.hasAttribute("tabindex")).toBe(false);
        fireEvent.focus(span);
        expect(screen.queryByRole("tooltip")).toBeNull();
        // Hover still works — only focus/tabIndex are skipped.
        fireEvent.mouseEnter(span);
        act(() => {
          vi.advanceTimersByTime(400);
        });
        expect(screen.getByRole("tooltip").textContent).toBe("Hint");
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves a natively focusable child's own tabIndex/focus wiring intact", () => {
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      const button = screen.getByRole("button");
      expect(button.tabIndex).toBe(0);
      fireEvent.focus(button);
      expect(screen.getByRole("tooltip")).toBeTruthy();
    });

    it("respects an explicit tabIndex already on the child rather than overwriting it", () => {
      render(
        <Tooltip content="Hint">
          <div tabIndex={-1}>Custom</div>
        </Tooltip>,
      );
      expect(screen.getByText("Custom").tabIndex).toBe(-1);
    });
  });

  describe("ref composition and aria-describedby merging", () => {
    it("calls the child's own ref callback in addition to wiring the trigger", () => {
      const calls: Array<HTMLElement | null> = [];
      render(
        <Tooltip content="Hint">
          <button
            ref={(node) => {
              calls.push(node);
            }}
          >
            Trigger
          </button>
        </Tooltip>,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toBe(screen.getByRole("button"));
    });

    it("merges an existing aria-describedby with the tooltip's own id instead of replacing it", () => {
      render(
        <Tooltip content="Hint">
          <button aria-describedby="existing-desc">Trigger</button>
        </Tooltip>,
      );
      const button = screen.getByRole("button");
      expect(button.getAttribute("aria-describedby")).toBe("existing-desc");
      fireEvent.focus(button);
      const tooltip = screen.getByRole("tooltip");
      expect(button.getAttribute("aria-describedby")).toBe(`existing-desc ${tooltip.id}`);
      fireEvent.blur(button);
      expect(button.getAttribute("aria-describedby")).toBe("existing-desc");
    });
  });

  describe("fixed positioning (shared with the churn tooltip's mechanics)", () => {
    afterEach(() => vi.restoreAllMocks());

    it("positions the tooltip fixed, below the trigger when there's room", () => {
      setViewport(1200, 800);
      mockRects({
        button: { top: 100, left: 50, bottom: 120, right: 150, width: 100, height: 20 },
        '[role="tooltip"]': { width: 220, height: 80 },
      });
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByRole("button"));
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.style.position).toBe("fixed");
      expect(tooltip.style.top).toBe("120px");
      expect(tooltip.style.left).toBe("50px");
      expect(tooltip.hasAttribute("data-above")).toBe(false);
    });

    it("flips above the trigger when there's no room below", () => {
      setViewport(1200, 200);
      mockRects({
        button: { top: 150, left: 50, bottom: 170, right: 150, width: 100, height: 20 },
        '[role="tooltip"]': { width: 220, height: 80 },
      });
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByRole("button"));
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.style.top).toBe("70px");
      expect(tooltip.hasAttribute("data-above")).toBe(true);
    });

    it("clamps left/right into the viewport with a margin", () => {
      setViewport(300, 800);
      mockRects({
        button: { top: 100, left: 250, bottom: 120, right: 350, width: 100, height: 20 },
        '[role="tooltip"]': { width: 220, height: 80 },
      });
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByRole("button"));
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.style.left).toBe("72px");
    });

    it("dismisses on scroll and resize, same as the churn tooltip", () => {
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByRole("button"));
      expect(screen.getByRole("tooltip")).toBeTruthy();
      fireEvent.scroll(window);
      expect(screen.queryByRole("tooltip")).toBeNull();

      fireEvent.focus(screen.getByRole("button"));
      expect(screen.getByRole("tooltip")).toBeTruthy();
      fireEvent.resize(window);
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
  });

  // #13: "the session tooltip doesn't go away when moving the mouse to the
  // right and down, it just stays there. I saw this on Safari." Root cause
  // (react-dom 19.2): React's synthetic `mouseleave`/`blur` sets `target` to
  // the INNERMOST node the pointer/focus was actually on, not
  // `currentTarget` — so leaving a trigger through one of its own nested
  // triggers (a PR tab's own `×` button, itself a tooltip trigger, at the
  // tab's right edge) makes `isNestedTriggerEvent` read a real leave of the
  // OUTER trigger as "a nested trigger's own leave, not mine", and swallow
  // it — the tooltip that never goes away. Two fixes, verified separately: a
  // real leave decided by `relatedTarget` (Chrome/Firefox-reliable, no
  // dependency on the event firing at all beyond React's own dispatch), and
  // an open-gated `pointermove` geometry check as a Safari-robust backstop
  // for a leave event that never fires in the first place.
  describe("closing on a real leave, even through a nested trigger (#13)", () => {
    it("closes the outer tooltip when the pointer exits through the nested close button", () => {
      render(<TabWithCloseButton />);
      const tab = screen.getByTestId("tab");
      const closeButton = screen.getByRole("button", { name: "Close" });

      fireEvent.focus(tab);
      expect(screen.getByText("my-tab.ts — long/owner/repo#42")).toBeTruthy();

      // A real exit: `mouseout` (unlike `mouseleave`, it bubbles — this is
      // what React's enter/leave plugin actually listens for) fired on the
      // NESTED trigger, with `relatedTarget` outside the whole tree — the
      // pointer left through the `×` button, heading somewhere else
      // entirely. React dispatches the resulting synthetic `mouseleave` to
      // BOTH triggers with `target` fixed at the close button (the node the
      // pointer was actually on) — exactly the shape that used to trip
      // `isNestedTriggerEvent` for the outer trigger's own, very real, leave.
      const outside = document.createElement("div");
      document.body.appendChild(outside);
      fireEvent.mouseOut(closeButton, { relatedTarget: outside });

      expect(screen.queryByText("my-tab.ts — long/owner/repo#42")).toBeNull();
      // The nested tooltip closed too — this was never about keeping IT open.
      expect(screen.queryByText("Close tab")).toBeNull();
    });

    it("does NOT close the outer tooltip when the pointer moves from the tab straight onto its own nested trigger", () => {
      render(<TabWithCloseButton />);
      const tab = screen.getByTestId("tab");
      const closeButton = screen.getByRole("button", { name: "Close" });

      fireEvent.focus(tab);
      expect(screen.getByText("my-tab.ts — long/owner/repo#42")).toBeTruthy();

      // The pointer moves from the tab onto the close button — still
      // entirely within the outer trigger's own DOM subtree, so the outer
      // tooltip must stay open (only the nested one's own open/close is
      // this event's business).
      fireEvent.mouseOut(tab, { relatedTarget: closeButton });
      expect(screen.getByText("my-tab.ts — long/owner/repo#42")).toBeTruthy();
    });
  });

  // The Safari-robust half of the #13 fix: independent of any leave event
  // firing at all, a `pointermove` while open asks where the pointer IS.
  describe("pointer-position safety net (#13)", () => {
    afterEach(() => vi.restoreAllMocks());

    const mockTriggerAndTooltipRects = (): void =>
      mockRects({
        button: { top: 100, left: 50, bottom: 120, right: 150, width: 100, height: 20 },
        '[role="tooltip"]': { top: 120, left: 50, bottom: 200, right: 270, width: 220, height: 80 },
      });

    it("closes once the pointer is confirmed outside both boxes, with no leave event involved at all", () => {
      mockTriggerAndTooltipRects();
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByRole("button"));
      expect(screen.getByRole("tooltip")).toBeTruthy();
      // No mouseleave/blur ever fires — as if Safari simply dropped it. A
      // synthetic pointer position far outside both boxes must still close it.
      fireEvent.pointerMove(document.body, { clientX: 999, clientY: 999 });
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("stays open while the pointer sits inside the tooltip's own box, below-right of the trigger", () => {
      mockTriggerAndTooltipRects();
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByRole("button"));
      // Right and down from the trigger — landing inside the tooltip's own
      // (flush, below-right) box, exactly the direction the report names.
      fireEvent.pointerMove(document.body, { clientX: 200, clientY: 150 });
      expect(screen.getByRole("tooltip")).toBeTruthy();
    });

    it("does not close a focus-opened tooltip just because the pointer is elsewhere", () => {
      mockTriggerAndTooltipRects();
      render(
        <Tooltip content="Hint">
          <button>Trigger</button>
        </Tooltip>,
      );
      stubFocusRing(true);
      const button = screen.getByRole("button");
      act(() => button.focus());
      expect(screen.getByRole("tooltip")).toBeTruthy();
      // A focused trigger describes itself regardless of where the mouse
      // happens to be (WCAG 1.4.13) — the pointer safety net must not
      // override that.
      fireEvent.pointerMove(document.body, { clientX: 999, clientY: 999 });
      expect(screen.getByRole("tooltip")).toBeTruthy();
    });
  });

  // A caller coordinating several tooltips against each other (the PR tab
  // strip's hover-intent "warm window", PrTabs.tsx) needs `onOpenChange` to
  // report exactly the TRANSITIONS a viewer would see — no leading `false`
  // on mount (nothing was ever open), and a `false` on unmount if the
  // tooltip was still open when its trigger left the DOM (a tab closed
  // while its card was open).
  describe("onOpenChange reports transitions, not every render", () => {
    it("calls nothing just from mounting", () => {
      const calls: boolean[] = [];
      render(<OpenChangeHarness onOpenChange={(open) => calls.push(open)} />);
      expect(calls).toEqual([]);
    });

    it("calls [true] once opened", () => {
      const calls: boolean[] = [];
      render(<OpenChangeHarness onOpenChange={(open) => calls.push(open)} />);
      act(() => {
        fireEvent.focus(screen.getByRole("button"));
      });
      expect(calls).toEqual([true]);
    });

    it("calls [true, false] once opened then closed", () => {
      const calls: boolean[] = [];
      render(<OpenChangeHarness onOpenChange={(open) => calls.push(open)} />);
      const button = screen.getByRole("button");
      act(() => {
        fireEvent.focus(button);
      });
      act(() => {
        fireEvent.blur(button);
      });
      expect(calls).toEqual([true, false]);
    });

    it("calls [true, false] when the trigger unmounts while still open — never just [true]", () => {
      const calls: boolean[] = [];
      const { rerender } = render(<OpenChangeHarness onOpenChange={(open) => calls.push(open)} />);
      act(() => {
        fireEvent.focus(screen.getByRole("button"));
      });
      expect(calls).toEqual([true]);
      // The tab closes (its whole `Tooltip` unmounts) with no blur/leave
      // event ever firing first — exactly a tab's `×` button removing the
      // tab from the strip while its card is open.
      rerender(<div />);
      expect(calls).toEqual([true, false]);
    });

    it("never double-reports a close already seen before unmount", () => {
      const calls: boolean[] = [];
      const { rerender } = render(<OpenChangeHarness onOpenChange={(open) => calls.push(open)} />);
      const button = screen.getByRole("button");
      act(() => {
        fireEvent.focus(button);
      });
      act(() => {
        fireEvent.blur(button);
      });
      expect(calls).toEqual([true, false]);
      rerender(<div />);
      expect(calls).toEqual([true, false]);
    });

    // `main.tsx` renders under `<StrictMode>`, which double-invokes every
    // mount effect in dev (React 19's own diagnostic: run effects, run
    // their cleanups, run them again) — this effect's body ran TWICE with
    // the SAME `open: false` before anything real happened. A one-shot
    // "have I run yet" flag only recognizes the FIRST of those two runs;
    // the second one fell through and reported the still-`false` value as
    // if it were a real transition, producing a spurious leading `false`.
    it("under StrictMode's double-invoked mount effect: still reports nothing on mount, then [true]", () => {
      const calls: boolean[] = [];
      render(
        <StrictMode>
          <OpenChangeHarness onOpenChange={(open) => calls.push(open)} />
        </StrictMode>,
      );
      expect(calls).toEqual([]);
      act(() => {
        fireEvent.focus(screen.getByRole("button"));
      });
      expect(calls).toEqual([true]);
    });
  });

  describe("suppressed — a caller's gesture wins over the tooltip", () => {
    beforeEach(() => vi.useFakeTimers());

    it("closes a tooltip that was already open when suppression starts", () => {
      const { rerender } = render(<SuppressedHarness suppressed={false} />);
      act(() => {
        fireEvent.focus(screen.getByRole("button"));
      });
      expect(screen.getByRole("tooltip")).toBeTruthy();

      rerender(<SuppressedHarness suppressed />);
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("does not spring it back open when suppression lifts with no new hover or focus", () => {
      const { rerender } = render(<SuppressedHarness suppressed={false} />);
      act(() => {
        fireEvent.focus(screen.getByRole("button"));
      });
      rerender(<SuppressedHarness suppressed />);
      rerender(<SuppressedHarness suppressed={false} />);
      // Really closed, not merely hidden: the hook's own state was reset, so
      // there is nothing left to reveal.
      expect(screen.queryByRole("tooltip")).toBeNull();
      // …and it still works afterwards.
      act(() => {
        fireEvent.mouseEnter(screen.getByRole("button"));
      });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.getByRole("tooltip")).toBeTruthy();
    });

    it("keeps one that opens DURING suppression off screen too (a hover-intent timer landing mid-gesture)", () => {
      const { rerender } = render(<SuppressedHarness suppressed={false} />);
      // The intent timer starts before the gesture does and fires while it is
      // in flight. `openNow` is gated, so this never enters the open state at
      // all — the timer resolves into a no-op rather than an open-then-close.
      act(() => {
        fireEvent.mouseEnter(screen.getByRole("button"));
      });
      rerender(<SuppressedHarness suppressed />);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    // The defect this replaced: suppression used to close AFTER `open` had
    // already gone true, so `onOpenChange` reported a full open→close pair for
    // a card that was never painted. `PrTabs`' warm-hover window counts those,
    // which is how hesitating over a tab mid-drag left the strip primed to pop
    // a 360px card in 30ms on the next hover.
    it("reports NOTHING through onOpenChange for a hover that lands while suppressed", () => {
      const calls: boolean[] = [];
      render(
        <Tooltip content="Hint" suppressed onOpenChange={(open) => calls.push(open)}>
          <button type="button">Trigger</button>
        </Tooltip>,
      );
      act(() => {
        fireEvent.mouseEnter(screen.getByRole("button"));
      });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(calls).toEqual([]);
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("reports NOTHING for a FOCUS that lands while suppressed", () => {
      const calls: boolean[] = [];
      render(
        <Tooltip content="Hint" suppressed onOpenChange={(open) => calls.push(open)}>
          <button type="button">Trigger</button>
        </Tooltip>,
      );
      // Focus normally opens with no delay at all, so there is not even an
      // intent timer between the event and the state it used to enter.
      act(() => {
        fireEvent.focus(screen.getByRole("button"));
      });
      expect(calls).toEqual([]);
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("still reports the close of a card that WAS open when suppression started", () => {
      // The one transition that is real and must survive: this card was painted,
      // so its consumers are entitled to hear it go away.
      const calls: boolean[] = [];
      const Harness = ({ suppressed }: { suppressed: boolean }): ReactNode => (
        <Tooltip content="Hint" suppressed={suppressed} onOpenChange={(open) => calls.push(open)}>
          <button type="button">Trigger</button>
        </Tooltip>
      );
      const { rerender } = render(<Harness suppressed={false} />);
      act(() => {
        fireEvent.focus(screen.getByRole("button"));
      });
      expect(calls).toEqual([true]);
      rerender(<Harness suppressed />);
      expect(calls).toEqual([true, false]);
    });
  });

  describe("Tooltip variants, layers, and key hints", () => {
    it("renders default width and layer attributes when omitted", () => {
      render(
        <Tooltip content="Default tip" hoverDelayMs={0}>
          <button type="button">Trigger</button>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByRole("button"));
      const tip = screen.getByRole("tooltip");
      expect(tip.getAttribute("data-surface")).toBe("tooltip");
      expect(tip.getAttribute("data-width")).toBe("default");
      expect(tip.getAttribute("data-layer")).toBe("default");
    });

    it("renders kbd key hints inside structured tooltip content", () => {
      render(
        <Tooltip
          content={
            <>
              Open finder <kbd>⌘K</kbd>
            </>
          }
          hoverDelayMs={0}
        >
          <button type="button">Trigger</button>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByRole("button"));
      const tip = screen.getByRole("tooltip");
      expect(tip.querySelector("kbd")?.textContent).toBe("⌘K");
    });

    it("supports width and layer props on the primitive", () => {
      const { rerender } = render(
        <Tooltip content="Wide tip" width="wide" hoverDelayMs={0}>
          <button type="button">Trigger</button>
        </Tooltip>,
      );
      fireEvent.focus(screen.getByRole("button"));
      let tip = screen.getByRole("tooltip");
      expect(tip.getAttribute("data-width")).toBe("wide");
      expect(tip.getAttribute("data-layer")).toBe("default");

      rerender(
        <Tooltip content="Layer tip" layer="popover" hoverDelayMs={0}>
          <button type="button">Trigger</button>
        </Tooltip>,
      );
      tip = screen.getByRole("tooltip");
      expect(tip.getAttribute("data-width")).toBe("default");
      expect(tip.getAttribute("data-layer")).toBe("popover");
    });

    it("auto-elevates tooltips rendered inside a dialog/sheet above z-sheet", () => {
      render(
        <div role="dialog" aria-label="Settings">
          <Tooltip content="Match system theme" hoverDelayMs={0}>
            <button type="button">System</button>
          </Tooltip>
        </div>,
      );
      fireEvent.focus(screen.getByRole("button", { name: "System" }));
      expect(screen.getByRole("tooltip").getAttribute("data-layer")).toBe("popover");
    });
  });
});
